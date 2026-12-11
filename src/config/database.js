const mysql = require('mysql2/promise');

const pool = mysql.createPool({
    host: '127.0.0.1',
    port: 3306,              // Đổi thành 3308 nếu WAMP của bạn báo Port used by MySQL là 3308
    user: 'root',
    password: '',            // Mặc định của WAMP là rỗng
    database: 'schema',      // Khớp đúng tên Database 'schema' trong ảnh phpMyAdmin của bạn
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
});

// Kiểm tra kết nối và bắt lỗi an toàn (không làm sập server)
pool.getConnection()
    .then(connection => {
        console.log('✅ Đã kết nối thành công tới MySQL của WAMP [schema]!');
        connection.release();
    })
    .catch(err => {
        console.error('❌ Lỗi kết nối MySQL (WAMP):', err.code, '-', err.message);
    });

module.exports = pool;