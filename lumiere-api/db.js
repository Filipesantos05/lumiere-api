// db.js — Pool de ligações PostgreSQL
const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on('error', (err) => {
  console.error('[DB] Erro inesperado na pool:', err.message);
});

// Wrapper simples: await db.query(sql, params)
const db = {
  query:   (text, params) => pool.query(text, params),
  connect: ()             => pool.connect(),
  pool,
};

module.exports = db;
