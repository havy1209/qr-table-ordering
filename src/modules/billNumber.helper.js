const pool = require("../config/database");

async function ensureBillNumberSchema() {
  const [columns] = await pool.query(
    "SHOW COLUMNS FROM bills_payments LIKE 'display_number'",
  );
  if (columns.length === 0) {
    try {
      await pool.query(
        "ALTER TABLE bills_payments ADD COLUMN display_number BIGINT NULL",
      );
    } catch (error) {
      if (error.errno !== 1060) throw error;
    }
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS bill_number_sequence (
      id TINYINT NOT NULL PRIMARY KEY,
      next_number BIGINT NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(
    "INSERT IGNORE INTO bill_number_sequence (id, next_number) VALUES (1, 1)",
  );

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[sequence]] = await conn.query(
      "SELECT next_number FROM bill_number_sequence WHERE id = 1 FOR UPDATE",
    );
    const [[existing]] = await conn.query(
      "SELECT COALESCE(MAX(display_number), 0) AS max_number FROM bills_payments",
    );
    let nextNumber = Math.max(
      Number(sequence.next_number),
      Number(existing.max_number) + 1,
    );
    const [unassignedBills] = await conn.query(
      "SELECT id FROM bills_payments WHERE display_number IS NULL ORDER BY id ASC FOR UPDATE",
    );

    for (const bill of unassignedBills) {
      await conn.query(
        "UPDATE bills_payments SET display_number = ? WHERE id = ?",
        [nextNumber, bill.id],
      );
      nextNumber += 1;
    }

    await conn.query(
      "UPDATE bill_number_sequence SET next_number = ? WHERE id = 1",
      [nextNumber],
    );
    await conn.commit();
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }

  const [indexes] = await pool.query(
    "SELECT index_name FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'bills_payments' AND index_name = 'uq_bills_display_number' LIMIT 1",
  );
  if (indexes.length === 0) {
    try {
      await pool.query(
        "ALTER TABLE bills_payments ADD UNIQUE INDEX uq_bills_display_number (display_number)",
      );
    } catch (error) {
      if (error.errno !== 1061) throw error;
    }
  }
}

async function insertBillWithDisplayNumber(
  conn,
  { tableId, subtotal = 0, finalAmount = 0 },
) {
  const [sequences] = await conn.query(
    "SELECT next_number FROM bill_number_sequence WHERE id = 1 FOR UPDATE",
  );
  if (sequences.length === 0) {
    throw new Error("Bộ đếm số hóa đơn chưa được khởi tạo.");
  }

  const displayNumber = Number(sequences[0].next_number);
  if (!Number.isSafeInteger(displayNumber) || displayNumber < 1) {
    throw new Error("Bộ đếm số hóa đơn không hợp lệ.");
  }

  await conn.query(
    "UPDATE bill_number_sequence SET next_number = next_number + 1 WHERE id = 1",
  );
  const [result] = await conn.query(
    `INSERT INTO bills_payments
       (table_id, subtotal, discount_amount, final_amount, is_paid, payment_method, display_number)
     VALUES (?, ?, 0, ?, FALSE, NULL, ?)`,
    [tableId, subtotal, finalAmount, displayNumber],
  );

  return {
    billId: result.insertId,
    displayNumber,
  };
}

module.exports = {
  ensureBillNumberSchema,
  insertBillWithDisplayNumber,
};
