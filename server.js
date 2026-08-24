const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const sqlite3 = require('sqlite3').verbose();
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const PDFDocument = require('pdfkit');
const nodemailer = require('nodemailer');
const { Pool } = require('pg');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const dataDir = path.join(__dirname, 'data');
app.set('trust proxy', 1);
const uploadsDir = path.join(dataDir, 'uploads');
const dbPath = process.env.DB_PATH || path.join(dataDir, 'college_attendance.db');
const usePostgres = process.env.DB_TYPE === 'postgres' || Boolean(process.env.GOOGLE_CLOUD_SQL_HOST);

function canAccessDepartment(user, departmentName) {
  if (!user || !departmentName) return false;
  if (user.role === 'admin' || user.role === 'principal') return true;
  if (user.role === 'staff') {
    return Boolean(user.department) && user.department.toLowerCase() === String(departmentName).toLowerCase();
  }
  return false;
}

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(uploadsDir, { recursive: true });

const pgPool = usePostgres
  ? new Pool({
      connectionString:
        process.env.DATABASE_URL ||
        `postgres://${process.env.GOOGLE_CLOUD_SQL_USER || 'postgres'}@${process.env.GOOGLE_CLOUD_SQL_HOST || 'localhost'}:${process.env.GOOGLE_CLOUD_SQL_PORT || 5432}/${process.env.GOOGLE_CLOUD_SQL_DATABASE || 'college_attendance'}`,
      user: process.env.GOOGLE_CLOUD_SQL_USER,
      host: process.env.GOOGLE_CLOUD_SQL_HOST,
      database: process.env.GOOGLE_CLOUD_SQL_DATABASE,
      password: process.env.GOOGLE_CLOUD_SQL_PASSWORD,
      port: Number(process.env.GOOGLE_CLOUD_SQL_PORT || 5432),
      ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : undefined
    })
  : null;

const db = usePostgres ? pgPool : new sqlite3.Database(dbPath);

const upload = multer({
  dest: uploadsDir,
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'text/csv' || file.originalname.endsWith('.csv')) {
      cb(null, true);
    } else {
      cb(new Error('Only CSV files are allowed for bulk upload.'));
    }
  }
});

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use(
  session({
    secret: process.env.SESSION_SECRET || 'vvp-college-secret-key',
    resave: false,
    saveUninitialized: false,
    proxy: true,
    cookie: {
      maxAge: 8 * 60 * 60 * 1000,
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production'
    }
  })
);

app.get('/', (req, res) => {
  if (req.session.user) {
    return res.redirect('/dashboard');
  }
  return res.redirect('/login');
});

const run = (sql, params = []) =>
  new Promise((resolve, reject) => {
    if (usePostgres) {
      db.query(sql, params, (err, result) => {
        if (err) return reject(err);
        resolve({ id: result.rows[0]?.id ?? null, changes: result.rowCount ?? 0 });
      });
      return;
    }

    db.run(sql, params, function (err) {
      if (err) {
        reject(err);
      } else {
        resolve({ id: this.lastID, changes: this.changes });
      }
    });
  });

const get = (sql, params = []) =>
  new Promise((resolve, reject) => {
    if (usePostgres) {
      db.query(sql, params, (err, result) => {
        if (err) return reject(err);
        resolve(result.rows[0] || null);
      });
      return;
    }

    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });

const all = (sql, params = []) =>
  new Promise((resolve, reject) => {
    if (usePostgres) {
      db.query(sql, params, (err, result) => {
        if (err) return reject(err);
        resolve(result.rows || []);
      });
      return;
    }

    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });

async function ensureColumn(tableName, columnName, columnDef) {
  if (usePostgres) {
    try {
      await run(`ALTER TABLE ${tableName} ADD COLUMN IF NOT EXISTS ${columnName} ${columnDef}`);
    } catch (error) {
      if (!String(error.message).toLowerCase().includes('already exists')) {
        throw error;
      }
    }
    return;
  }

  const existing = await all(`PRAGMA table_info(${tableName})`);
  if (!existing.some((column) => column.name === columnName)) {
    await run(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef}`);
  }
}

function parseCsvLine(line) {
  const fields = [];
  let current = '';
  let inQuotes = false;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    const nextChar = line[index + 1];

    if (char === '"') {
      if (inQuotes && nextChar === '"') {
        current += '"';
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === ',' && !inQuotes) {
      fields.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }

  fields.push(current.trim());
  return fields;
}

function parseCsvContent(csvText) {
  const lines = csvText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length < 2) {
    return [];
  }

  const headers = parseCsvLine(lines[0]).map((header) => header.toLowerCase().replace(/\s+/g, '_'));

  return lines.slice(1).map((line) => {
    const values = parseCsvLine(line);
    const record = {};
    headers.forEach((header, index) => {
      record[header] = values[index] || '';
    });
    return record;
  });
}

async function sendNotification(title, message, type = 'info', userId = null) {
  const createdAt = new Date().toISOString();
  await run(
    `INSERT INTO notifications (user_id, title, message, type, is_read, created_at) VALUES (?, ?, ?, ?, 0, ?)`,
    [userId, title, message, type, createdAt]
  );

  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: Number(process.env.SMTP_PORT || 587) === 465,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      }
    });

    const toAddress = process.env.NOTIFICATION_EMAIL || process.env.SMTP_USER;
    await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: toAddress,
      subject: title,
      text: message
    });
  }
}

async function initializeDatabase() {
  if (usePostgres) {
    await run(`
      CREATE TABLE IF NOT EXISTS departments (
        id SERIAL PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        head_name TEXT,
        total_students INTEGER DEFAULT 0
      )
    `);

    await run(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('admin', 'principal', 'staff')),
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        department TEXT,
        status TEXT DEFAULT 'approved'
      )
    `);

    await run(`
      CREATE TABLE IF NOT EXISTS password_resets (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        email TEXT NOT NULL,
        token TEXT NOT NULL,
        expires_at TIMESTAMP NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await run(`
      CREATE TABLE IF NOT EXISTS students (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        roll_no TEXT UNIQUE NOT NULL,
        year INTEGER NOT NULL,
        department_id INTEGER NOT NULL,
        phone TEXT
      )
    `);

    await run(`
      CREATE TABLE IF NOT EXISTS attendance (
        id SERIAL PRIMARY KEY,
        student_id INTEGER NOT NULL,
        department_id INTEGER NOT NULL,
        date TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('present', 'absent')),
        marked_by TEXT,
        remarks TEXT,
        UNIQUE(student_id, date)
      )
    `);

    await run(`
      CREATE TABLE IF NOT EXISTS notifications (
        id SERIAL PRIMARY KEY,
        user_id INTEGER,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        type TEXT DEFAULT 'info',
        is_read INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
  } else {
    await run(`
      CREATE TABLE IF NOT EXISTS departments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE NOT NULL,
        head_name TEXT,
        total_students INTEGER DEFAULT 0
      )
    `);

    await run(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('admin', 'principal', 'staff')),
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        department TEXT,
        status TEXT DEFAULT 'approved'
      )
    `);

    await run(`
      CREATE TABLE IF NOT EXISTS password_resets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        email TEXT NOT NULL,
        token TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await run(`
      CREATE TABLE IF NOT EXISTS students (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        roll_no TEXT UNIQUE NOT NULL,
        year INTEGER NOT NULL,
        department_id INTEGER NOT NULL,
        phone TEXT,
        FOREIGN KEY(department_id) REFERENCES departments(id)
      )
    `);

    await run(`
      CREATE TABLE IF NOT EXISTS attendance (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        student_id INTEGER NOT NULL,
        department_id INTEGER NOT NULL,
        date TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('present', 'absent')),
        marked_by TEXT,
        remarks TEXT,
        UNIQUE(student_id, date),
        FOREIGN KEY(student_id) REFERENCES students(id),
        FOREIGN KEY(department_id) REFERENCES departments(id)
      )
    `);

    await run(`
      CREATE TABLE IF NOT EXISTS notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        type TEXT DEFAULT 'info',
        is_read INTEGER DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }

  await ensureColumn('users', 'status', 'TEXT DEFAULT \'approved\'');
  await ensureColumn('users', 'department', 'TEXT');

  const departments = [
    { id: 1, name: 'Computer Science', head_name: 'Prof. A. Kulkarni', total_students: 0 },
    { id: 2, name: 'Information Technology', head_name: 'Dr. N. Deshmukh', total_students: 0 },
    { id: 3, name: 'Mechanical Engineering', head_name: 'Prof. R. Pawar', total_students: 0 },
    { id: 4, name: 'Civil Engineering', head_name: 'Prof. S. Patil', total_students: 0 },
    { id: 5, name: 'Electrical Engineering', head_name: 'Dr. M. Shah', total_students: 0 },
    { id: 6, name: 'Electronics & Telecommunication', head_name: 'Prof. K. Bhosale', total_students: 0 }
  ];

  for (const department of departments) {
    await run(
      `INSERT OR IGNORE INTO departments (id, name, head_name, total_students) VALUES (?, ?, ?, ?)`,
      [department.id, department.name, department.head_name, department.total_students]
    );
  }

  await run(
    `DELETE FROM users WHERE email IN ('admin@vvpcoe.edu', 'principal@vvpcoe.edu', 'staff@vvpcoe.edu')`
  );

  const students = [
    { name: 'Aarav Patil', roll_no: 'CS-101', year: 2, department_id: 1, phone: '9876543210' },
    { name: 'Sneha Shinde', roll_no: 'CS-102', year: 2, department_id: 1, phone: '9876543211' },
    { name: 'Vikram Jadhav', roll_no: 'IT-201', year: 3, department_id: 2, phone: '9876543212' },
    { name: 'Priya Kulkarni', roll_no: 'IT-202', year: 3, department_id: 2, phone: '9876543213' },
    { name: 'Rohit Deshmukh', roll_no: 'ME-301', year: 2, department_id: 3, phone: '9876543214' },
    { name: 'Neha Bhosale', roll_no: 'ME-302', year: 2, department_id: 3, phone: '9876543215' },
    { name: 'Siddhesh Pawar', roll_no: 'CE-401', year: 3, department_id: 4, phone: '9876543216' },
    { name: 'Anjali More', roll_no: 'CE-402', year: 3, department_id: 4, phone: '9876543217' },
    { name: 'Omkar Salunke', roll_no: 'EE-501', year: 2, department_id: 5, phone: '9876543218' },
    { name: 'Mitali Nair', roll_no: 'EE-502', year: 2, department_id: 5, phone: '9876543219' },
    { name: 'Tanmay Varma', roll_no: 'ET-601', year: 3, department_id: 6, phone: '9876543220' },
    { name: 'Kavya Rane', roll_no: 'ET-602', year: 3, department_id: 6, phone: '9876543221' }
  ];

  for (const student of students) {
    const existing = await get('SELECT id FROM students WHERE roll_no = ?', [student.roll_no]);
    if (!existing) {
      await run(
        `INSERT INTO students (name, roll_no, year, department_id, phone) VALUES (?, ?, ?, ?, ?)`,
        [student.name, student.roll_no, student.year, student.department_id, student.phone]
      );
    }
  }

  await run(`
    UPDATE departments
    SET total_students = (
      SELECT COUNT(*)
      FROM students
      WHERE students.department_id = departments.id
    )
  `);

  const today = new Date().toISOString().slice(0, 10);
  const sampleAttendance = [
    { student_id: 1, department_id: 1, date: today, status: 'present', marked_by: 'Department Staff', remarks: 'Regular attendance' },
    { student_id: 2, department_id: 1, date: today, status: 'absent', marked_by: 'Department Staff', remarks: 'Medical leave' },
    { student_id: 3, department_id: 2, date: today, status: 'present', marked_by: 'Department Staff', remarks: 'On time' },
    { student_id: 4, department_id: 2, date: today, status: 'present', marked_by: 'Department Staff', remarks: 'Regular' },
    { student_id: 5, department_id: 3, date: today, status: 'present', marked_by: 'Department Staff', remarks: 'Present' },
    { student_id: 7, department_id: 4, date: today, status: 'present', marked_by: 'Department Staff', remarks: 'Present' },
    { student_id: 8, department_id: 4, date: today, status: 'absent', marked_by: 'Department Staff', remarks: 'Leave approved' },
    { student_id: 9, department_id: 5, date: today, status: 'present', marked_by: 'Department Staff', remarks: 'Present' },
    { student_id: 10, department_id: 5, date: today, status: 'absent', marked_by: 'Department Staff', remarks: 'Late entry' }
  ];

  for (const record of sampleAttendance) {
    await run(
      `INSERT OR IGNORE INTO attendance (student_id, department_id, date, status, marked_by, remarks)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [record.student_id, record.department_id, record.date, record.status, record.marked_by, record.remarks]
    );
  }

  const notificationCount = await get('SELECT COUNT(*) AS count FROM notifications');
  if (!notificationCount || Number(notificationCount.count) === 0) {
    await sendNotification('System ready', 'The VVP college attendance suite is active and ready for departments.', 'success');
  }
}

app.get('/login', (req, res) => {
  if (req.session.user) {
    return res.redirect('/dashboard');
  }

  res.render('login', { error: null });
});

app.get('/signup', (req, res) => {
  if (req.session.user) {
    return res.redirect('/dashboard');
  }

  res.render('signup', { error: null });
});

app.get('/forgot-password', (req, res) => {
  res.render('forgot-password', { message: null, error: null });
});

app.post('/forgot-password', async (req, res) => {
  const { email } = req.body;
  const trimmedEmail = (email || '').trim();

  if (!trimmedEmail) {
    return res.render('forgot-password', { message: null, error: 'Please enter your email address.' });
  }

  const user = await get('SELECT * FROM users WHERE email = ?', [trimmedEmail]);
  if (!user) {
    return res.render('forgot-password', {
      message: 'If an account exists, a reset token was generated. Please continue to reset your password.',
      error: null
    });
  }

  const token = crypto.randomBytes(18).toString('hex');
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  await run(
    `INSERT INTO password_resets (user_id, email, token, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`,
    [user.id, user.email, token, expiresAt, new Date().toISOString()]
  );

  res.render('forgot-password', {
    message: `Reset token created. Use this token on the reset page: ${token}`,
    error: null
  });
});

app.get('/reset-password', (req, res) => {
  res.render('reset-password', { message: null, error: null, token: req.query.token || '' });
});

app.post('/reset-password', async (req, res) => {
  const { email, token, password } = req.body;
  if (!email || !token || !password) {
    return res.render('reset-password', { message: null, error: 'Please fill in all reset fields.', token: token || '' });
  }

  if (String(password).length < 6) {
    return res.render('reset-password', { message: null, error: 'Password must be at least 6 characters long.', token: token || '' });
  }

  const record = await get(
    `SELECT * FROM password_resets WHERE email = ? AND token = ? AND expires_at > ? ORDER BY id DESC LIMIT 1`,
    [String(email).trim(), String(token).trim(), new Date().toISOString()]
  );

  if (!record) {
    return res.render('reset-password', { message: null, error: 'Invalid or expired reset token.', token: token || '' });
  }

  const hash = await bcrypt.hash(password, 10);
  await run('UPDATE users SET password_hash = ? WHERE email = ?', [hash, String(email).trim()]);
  await run('DELETE FROM password_resets WHERE email = ?', [String(email).trim()]);

  res.render('reset-password', { message: 'Password reset successful. You can now log in.', error: null, token: '' });
});

app.post('/signup', async (req, res) => {
  const { name, email, password, role, department } = req.body;
  if (!name || !email || !password || !role) {
    return res.render('signup', { error: 'Please fill in all required fields.' });
  }

  const trimmedEmail = email.trim();
  const trimmedName = name.trim();
  if (password.length < 6) {
    return res.render('signup', { error: 'Password must be at least 6 characters long.' });
  }

  const existing = await get('SELECT id FROM users WHERE email = ?', [trimmedEmail]);
  if (existing) {
    return res.render('signup', { error: 'An account with this email already exists.' });
  }

  const approvedAdminCount = await get('SELECT COUNT(*) AS total FROM users WHERE role = ? AND status = ?', ['admin', 'approved']);
  const isFirstApprovedUser = !approvedAdminCount || Number(approvedAdminCount.total) === 0;
  const finalRole = isFirstApprovedUser ? 'admin' : role;
  const finalStatus = isFirstApprovedUser ? 'approved' : 'pending';
  const hash = await bcrypt.hash(password, 10);
  const result = await run(
    `INSERT INTO users (name, role, email, password_hash, department, status) VALUES (?, ?, ?, ?, ?, ?)`,
    [trimmedName, finalRole, trimmedEmail, hash, department || 'General', finalStatus]
  );

  if (finalStatus === 'pending') {
    await sendNotification('New account pending approval', `${trimmedName} requested ${finalRole} access.`, 'info', result.id);
    return res.render('signup', {
      error: 'Your account has been created and is pending admin approval.'
    });
  }

  req.session.user = {
    id: result.id,
    name: trimmedName,
    email: trimmedEmail,
    department: department || 'General',
    role: finalRole,
    status: finalStatus
  };

  res.redirect('/dashboard');
});

app.post('/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.render('login', { error: 'Please enter both email and password.' });
  }

  const user = await get('SELECT * FROM users WHERE email = ?', [email.trim()]);
  if (!user) {
    return res.render('login', { error: 'Invalid credentials. Please try again.' });
  }

  if (user.status && user.status !== 'approved') {
    return res.render('login', { error: 'Your account is pending administrator approval.' });
  }

  const match = await bcrypt.compare(password, user.password_hash);
  if (!match) {
    return res.render('login', { error: 'Invalid credentials. Please try again.' });
  }

  req.session.user = {
    id: user.id,
    name: user.name,
    email: user.email,
    department: user.department,
    role: user.role,
    status: user.status || 'approved'
  };

  res.redirect('/dashboard');
});

app.get('/logout', (req, res) => {
  req.session.destroy(() => {
    res.redirect('/login');
  });
});

app.get('/profile', async (req, res) => {
  if (!req.session.user) {
    return res.redirect('/login');
  }

  const user = await get('SELECT * FROM users WHERE id = ?', [req.session.user.id]);
  res.render('profile', {
    user: user || req.session.user,
    error: null,
    message: null,
    roleLabel: (user?.role || req.session.user.role).charAt(0).toUpperCase() + (user?.role || req.session.user.role).slice(1)
  });
});

app.post('/profile', async (req, res) => {
  if (!req.session.user) {
    return res.redirect('/login');
  }

  const currentUser = req.session.user;
  const { name, department, role } = req.body;
  const updatedName = String(name || '').trim();
  const updatedDepartment = String(department || '').trim();

  if (!updatedName) {
    return res.render('profile', {
      user: currentUser,
      error: 'Name is required.',
      message: null,
      roleLabel: currentUser.role.charAt(0).toUpperCase() + currentUser.role.slice(1)
    });
  }

  const nextRole = currentUser.role === 'admin' && role ? role : currentUser.role;
  await run(
    `UPDATE users SET name = ?, department = ?, role = ? WHERE id = ?`,
    [updatedName, updatedDepartment || currentUser.department, nextRole, currentUser.id]
  );

  currentUser.name = updatedName;
  currentUser.department = updatedDepartment || currentUser.department;
  currentUser.role = nextRole;
  req.session.user = currentUser;

  res.render('profile', {
    user: currentUser,
    error: null,
    message: 'Profile updated successfully.',
    roleLabel: nextRole.charAt(0).toUpperCase() + nextRole.slice(1)
  });
});

app.get('/approvals', async (req, res) => {
  if (!req.session.user) {
    return res.redirect('/login');
  }

  if (req.session.user.role !== 'admin') {
    return res.redirect('/dashboard');
  }

  const pendingUsers = await all("SELECT * FROM users WHERE status = 'pending' ORDER BY id DESC");
  res.render('approvals', {
    user: req.session.user,
    pendingUsers,
    roleLabel: req.session.user.role.charAt(0).toUpperCase() + req.session.user.role.slice(1)
  });
});

app.post('/approvals/:id/:action', async (req, res) => {
  if (!req.session.user) {
    return res.redirect('/login');
  }

  if (req.session.user.role !== 'admin') {
    return res.status(403).send('Access denied');
  }

  const { id, action } = req.params;
  const status = action === 'approve' ? 'approved' : 'rejected';
  await run('UPDATE users SET status = ? WHERE id = ?', [status, Number(id)]);
  res.redirect('/approvals');
});

app.use((req, res, next) => {
  if (!req.session.user) {
    return res.redirect('/login');
  }
  next();
});

app.get('/dashboard', async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const user = req.session.user;
  const allDepartments = await all('SELECT * FROM departments ORDER BY name');
  const departments = user.role === 'staff'
    ? allDepartments.filter((department) => canAccessDepartment(user, department.name))
    : allDepartments;

  const studentsQuery = user.role === 'staff'
    ? `
        SELECT s.*, d.name AS department_name
        FROM students s
        JOIN departments d ON d.id = s.department_id
        WHERE d.name = ?
        ORDER BY d.name, s.name
      `
    : `
        SELECT s.*, d.name AS department_name
        FROM students s
        JOIN departments d ON d.id = s.department_id
        ORDER BY d.name, s.name
      `;

  const students = user.role === 'staff'
    ? await all(studentsQuery, [user.department || ''])
    : await all(studentsQuery);

  const departmentSummary = await all(
    `
      SELECT d.id, d.name, d.head_name, d.total_students,
             COUNT(CASE WHEN a.date = ? AND a.status = 'present' THEN 1 END) AS present_today,
             COUNT(CASE WHEN a.date = ? AND a.status = 'absent' THEN 1 END) AS absent_today,
             ROUND(
               (COUNT(CASE WHEN a.date = ? AND a.status = 'present' THEN 1 END) * 100.0) / NULLIF(COUNT(s.id), 0),
               2
             ) AS present_rate
      FROM departments d
      LEFT JOIN students s ON s.department_id = d.id
      LEFT JOIN attendance a ON a.student_id = s.id AND a.date = ?
      GROUP BY d.id, d.name, d.head_name, d.total_students
      ORDER BY d.name
    `,
    [today, today, today, today]
  );

  const stats = await get(
    `
      SELECT
        (SELECT COUNT(*) FROM students) AS total_students,
        (SELECT COUNT(*) FROM attendance WHERE date = ? AND status = 'present') AS present_today,
        (SELECT COUNT(*) FROM attendance WHERE date = ? AND status = 'absent') AS absent_today,
        (SELECT ROUND((COUNT(CASE WHEN status = 'present' THEN 1 END) * 100.0) / NULLIF(COUNT(*), 0), 2)
         FROM attendance WHERE date = ?) AS attendance_rate
    `,
    [today, today, today]
  );

  const recentAttendance = await all(
    `
      SELECT a.*, s.name AS student_name, d.name AS department_name
      FROM attendance a
      JOIN students s ON s.id = a.student_id
      JOIN departments d ON d.id = a.department_id
      ORDER BY a.date DESC, a.id DESC
      LIMIT 12
    `
  );

  const notifications = await all(
    `SELECT * FROM notifications ORDER BY id DESC LIMIT 8`
  );

  const summary = {
    totalStudents: Number(stats?.total_students || 0),
    presentToday: Number(stats?.present_today || 0),
    absentToday: Number(stats?.absent_today || 0),
    attendanceRate: Number(stats?.attendance_rate || 0)
  };

  res.render('dashboard', {
    user,
    departments,
    students,
    departmentSummary,
    recentAttendance,
    notifications,
    summary,
    today,
    roleLabel: user.role.charAt(0).toUpperCase() + user.role.slice(1)
  });
});

app.get('/students', async (req, res) => {
  const user = req.session.user;
  const allDepartments = await all('SELECT * FROM departments ORDER BY name');
  const departments = user.role === 'staff'
    ? allDepartments.filter((department) => canAccessDepartment(user, department.name))
    : allDepartments;

  const studentsQuery = user.role === 'staff'
    ? `
        SELECT s.*, d.name AS department_name
        FROM students s
        JOIN departments d ON d.id = s.department_id
        WHERE d.name = ?
        ORDER BY d.name, s.name
      `
    : `
        SELECT s.*, d.name AS department_name
        FROM students s
        JOIN departments d ON d.id = s.department_id
        ORDER BY d.name, s.name
      `;

  const students = user.role === 'staff'
    ? await all(studentsQuery, [user.department || ''])
    : await all(studentsQuery);

  res.render('students', {
    user,
    students,
    departments,
    roleLabel: user.role.charAt(0).toUpperCase() + user.role.slice(1)
  });
});

app.get('/api/notifications', async (req, res) => {
  const notifications = await all('SELECT * FROM notifications ORDER BY id DESC LIMIT 8');
  res.json(notifications);
});

app.get('/api/summary', async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const summary = await all(
    `
      SELECT d.name,
             COUNT(s.id) AS total_students,
             COUNT(CASE WHEN a.date = ? AND a.status = 'present' THEN 1 END) AS present_today,
             ROUND(
               (COUNT(CASE WHEN a.date = ? AND a.status = 'present' THEN 1 END) * 100.0) / NULLIF(COUNT(s.id), 0),
               2
             ) AS present_rate
      FROM departments d
      LEFT JOIN students s ON s.department_id = d.id
      LEFT JOIN attendance a ON a.student_id = s.id AND a.date = ?
      GROUP BY d.id, d.name
      ORDER BY d.name
    `,
    [today, today, today]
  );

  res.json(summary);
});

app.post('/api/students', async (req, res) => {
  const user = req.session.user;
  if (!user || !['admin', 'staff'].includes(user.role)) {
    return res.status(403).json({ message: 'Only admin or staff can register students.' });
  }

  const { name, roll_no, year, departmentId, phone } = req.body;
  if (!name || !roll_no || !year || !departmentId) {
    return res.status(400).json({ message: 'Name, roll number, year, and department are required.' });
  }

  const department = await get('SELECT * FROM departments WHERE id = ?', [Number(departmentId)]);
  if (!department) {
    return res.status(404).json({ message: 'Department not found.' });
  }

  if (user.role === 'staff' && !canAccessDepartment(user, department.name)) {
    return res.status(403).json({ message: 'Staff users can only register students in their own department.' });
  }

  const existingStudent = await get('SELECT id FROM students WHERE roll_no = ?', [roll_no.trim()]);
  if (existingStudent) {
    return res.status(409).json({ message: 'Student roll number already exists in the system.' });
  }

  await run(
    `INSERT INTO students (name, roll_no, year, department_id, phone) VALUES (?, ?, ?, ?, ?)`,
    [name.trim(), roll_no.trim(), Number(year), Number(departmentId), phone || '']
  );

  await run(
    `UPDATE departments SET total_students = (SELECT COUNT(*) FROM students WHERE department_id = ?) WHERE id = ?`,
    [Number(departmentId), Number(departmentId)]
  );

  await sendNotification('New student added', `${name.trim()} was registered for ${department.name}.`, 'success', user.id);

  res.status(201).json({ message: 'Student registered successfully.' });
});

app.post('/api/students/upload', upload.single('csvFile'), async (req, res) => {
  const user = req.session.user;
  if (!user || !['admin', 'staff'].includes(user.role)) {
    return res.status(403).json({ message: 'Only admin or staff can upload student data.' });
  }

  if (!req.file) {
    return res.status(400).json({ message: 'Please select a CSV file to upload.' });
  }

  if (user.role === 'staff') {
    const allowedDepartments = await all('SELECT name FROM departments WHERE name = ?', [user.department || '']);
    if (!allowedDepartments.length) {
      return res.status(403).json({ message: 'Staff users cannot upload data outside their department.' });
    }
  }

  try {
    const csvText = fs.readFileSync(req.file.path, 'utf8');
    const rows = parseCsvContent(csvText);

    if (!rows.length) {
      return res.status(400).json({ message: 'The CSV file is empty or invalid.' });
    }

    const departments = await all('SELECT id, name FROM departments');
    const departmentMap = new Map(departments.map((dept) => [dept.name.toLowerCase(), dept.id]));
    let added = 0;

    for (const row of rows) {
      const name = row.name || row.student_name;
      const rollNo = row.roll_no || row.roll_number;
      const year = Number(row.year || 1);
      const deptName = (row.department || row.department_name || '').trim();
      const phone = row.phone || '';

      if (!name || !rollNo || !deptName) {
        continue;
      }

      const departmentId = departmentMap.get(deptName.toLowerCase());
      if (!departmentId) {
        continue;
      }

      const existing = await get('SELECT id FROM students WHERE roll_no = ?', [rollNo.trim()]);
      if (!existing) {
        await run(
          `INSERT INTO students (name, roll_no, year, department_id, phone) VALUES (?, ?, ?, ?, ?)`,
          [name.trim(), rollNo.trim(), year, departmentId, phone]
        );
        added += 1;
      }
    }

    await run(`
      UPDATE departments
      SET total_students = (
        SELECT COUNT(*)
        FROM students
        WHERE students.department_id = departments.id
      )
    `);

    await sendNotification('Bulk upload complete', `${added} student records were imported successfully.`, 'info', user.id);

    fs.unlinkSync(req.file.path);
    res.status(200).json({ message: `Bulk upload completed. ${added} new student records were added.` });
  } catch (error) {
    if (req.file && fs.existsSync(req.file.path)) {
      fs.unlinkSync(req.file.path);
    }
    res.status(500).json({ message: 'Unable to process the CSV upload.', error: error.message });
  }
});

app.post('/api/attendance', async (req, res) => {
  const user = req.session.user;
  if (!user || !['admin', 'staff'].includes(user.role)) {
    return res.status(403).json({ message: 'Only admin and staff can mark attendance.' });
  }

  const { studentId, departmentId, date, status } = req.body;
  if (!studentId || !departmentId || !date || !status) {
    return res.status(400).json({ message: 'All attendance fields are required.' });
  }

  const validStatus = ['present', 'absent'];
  if (!validStatus.includes(status)) {
    return res.status(400).json({ message: 'Attendance status must be present or absent.' });
  }

  const student = await get('SELECT * FROM students WHERE id = ?', [Number(studentId)]);
  const department = await get('SELECT * FROM departments WHERE id = ?', [Number(departmentId)]);
  if (!student || !department) {
    return res.status(404).json({ message: 'Student or department not found.' });
  }

  await run(
    `
      INSERT INTO attendance (student_id, department_id, date, status, marked_by, remarks)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(student_id, date)
      DO UPDATE SET status = excluded.status, marked_by = excluded.marked_by, remarks = excluded.remarks
    `,
    [Number(studentId), Number(departmentId), date, status, user.name, `Marked by ${user.name}`]
  );

  if (status === 'absent') {
    await sendNotification(
      'Attendance alert',
      `${student.name} in ${department.name} was marked absent on ${date}.`,
      'warning',
      user.id
    );
  }

  return res.status(200).json({ message: 'Attendance saved successfully.' });
});

app.get('/reports/attendance.xlsx', async (req, res) => {
  const rows = await all(`
    SELECT s.name AS student_name, d.name AS department_name, a.date, a.status, a.marked_by
    FROM attendance a
    JOIN students s ON s.id = a.student_id
    JOIN departments d ON d.id = a.department_id
    ORDER BY a.date DESC, s.name ASC
  `);

  const csvLines = [
    ['Student Name', 'Department', 'Date', 'Status', 'Marked By'],
    ...rows.map((row) => [row.student_name, row.department_name, row.date, row.status, row.marked_by || ''])
  ];

  const csv = csvLines.map((line) => line.map((value) => `"${String(value ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');

  res.setHeader('Content-Type', 'application/vnd.ms-excel; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="vvp-attendance-export.csv"');
  res.send(csv);
});

app.get('/reports/attendance.pdf', async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const summary = await all(
    `
      SELECT d.name, d.total_students,
             COUNT(CASE WHEN a.date = ? AND a.status = 'present' THEN 1 END) AS present_today,
             COUNT(CASE WHEN a.date = ? AND a.status = 'absent' THEN 1 END) AS absent_today,
             ROUND((COUNT(CASE WHEN a.date = ? AND a.status = 'present' THEN 1 END) * 100.0) / NULLIF(COUNT(s.id), 0), 2) AS attendance_rate
      FROM departments d
      LEFT JOIN students s ON s.department_id = d.id
      LEFT JOIN attendance a ON a.student_id = s.id AND a.date = ?
      GROUP BY d.id, d.name, d.total_students
      ORDER BY d.name
    `,
    [today, today, today, today]
  );

  const doc = new PDFDocument({ margin: 40 });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="vvp-attendance-report-${today}.pdf"`);
  doc.pipe(res);

  doc.fontSize(20).text('Dr. Vithalrao Vikhe Patil College of Engineering', { align: 'center' });
  doc.moveDown();
  doc.fontSize(12).text(`Attendance Report - ${today}`, { align: 'center' });
  doc.moveDown();

  summary.forEach((department) => {
    doc.fontSize(12).text(`${department.name}: ${department.present_today || 0} Present | ${department.absent_today || 0} Absent | ${department.attendance_rate || 0}% Attendance`);
  });

  doc.moveDown();
  doc.fontSize(10).text('Generated from the online attendance system dashboard.');
  doc.end();
});

(async () => {
  await initializeDatabase();
  app.listen(PORT, HOST, () => {
    const localIp = process.env.HOST || '0.0.0.0';
    console.log(`College attendance system running at http://localhost:${PORT}`);
    console.log(`Accessible on your network at http://${localIp}:${PORT}`);
  });
})();
