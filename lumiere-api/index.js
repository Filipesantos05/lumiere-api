// index.js — Lumière Beauté API
// Executa com: node index.js  (ou nodemon para dev)
require('dotenv').config();
const express    = require('express');
const cors       = require('cors');
const crypto     = require('crypto');
const jwt        = require('jsonwebtoken');
const db         = require('./db');
const auth       = require('./middleware/auth');
const publicoRoutes    = require('./routes/publico');
const dashboardRoutes  = require('./routes/dashboard');
const marcacoesRoutes  = require('./routes/marcacoes');
const { clientesRouter, smsRouter } = require('./routes/clientes');

const app = express();

// ─── Middleware global ────────────────────────────────────────────────────────
app.use(cors({
  origin: process.env.FRONTEND_URL
    ? process.env.FRONTEND_URL.split(',')   // suporta múltiplas origens
    : '*',
  methods: ['GET','POST','PUT','DELETE','OPTIONS'],
  allowedHeaders: ['Content-Type','Authorization'],
}));
app.use(express.json({ limit: '1mb' }));

// Log de pedidos em desenvolvimento
if (process.env.NODE_ENV !== 'production') {
  app.use((req, _res, next) => {
    console.log(`${new Date().toISOString().slice(11,19)} ${req.method} ${req.path}`);
    next();
  });
}

// ─── Health check (sem auth) ──────────────────────────────────────────────────
app.get('/api/health', async (_req, res) => {
  try {
    const { rows: [r] } = await db.query(`
      SELECT
        (SELECT COUNT(*) FROM marcacoes
          WHERE DATE(inicio AT TIME ZONE 'Europe/Lisbon') = CURRENT_DATE
            AND estado NOT IN ('cancelada','falta')) AS hoje,
        (SELECT COUNT(*) FROM clientes WHERE ativo) AS total_clientes,
        NOW() AT TIME ZONE 'Europe/Lisbon'          AS hora_lisboa
    `);
    res.json({ estado: 'ok', db: 'ligada', ...r });
  } catch (e) {
    res.status(503).json({ estado: 'erro', db: 'desligada', detalhe: e.message });
  }
});

// ─── Autenticação ─────────────────────────────────────────────────────────────
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ erro: 'Email e password são obrigatórios.' });
  }

  const adminEmail = process.env.ADMIN_EMAIL;
  const adminHash  = process.env.ADMIN_PASSWORD_HASH;

  // Verifica credenciais
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const emailOk    = email === adminEmail;
  const passwordOk = adminHash && sha(password) === adminHash;

  if (!emailOk || !passwordOk) {
    // Delay para dificultar brute-force
    await new Promise(r => setTimeout(r, 600));
    return res.status(401).json({ erro: 'Email ou password incorretos.' });
  }

  const token = jwt.sign(
    { email, role: 'admin' },
    process.env.JWT_SECRET,
    { expiresIn: '8h' }
  );

  res.json({ token, expira_em: '8h', email });
});

app.post('/api/auth/verificar', (req, res) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return res.status(401).json({ valido: false });
  try {
    const payload = jwt.verify(header.slice(7), process.env.JWT_SECRET);
    res.json({ valido: true, email: payload.email });
  } catch {
    res.status(401).json({ valido: false });
  }
});

// ─── Rotas públicas (sem autenticação) ───────────────────────────────────────
app.use('/api', publicoRoutes);

// ─── Rotas protegidas (requerem token JWT) ────────────────────────────────────
app.use('/api/dashboard', auth, dashboardRoutes);
app.use('/api/marcacoes',  auth, marcacoesRoutes);
app.use('/api/clientes',   auth, clientesRouter);
app.use('/api/sms',        auth, smsRouter);

// ─── Webhook Vonage (sem auth — usa validação por IP ou assinatura) ───────────
app.post('/webhook/vonage/delivery', async (req, res) => {
  // Vonage envia delivery receipts aqui
  const { messageId, status } = req.body;
  if (messageId && status === 'delivered') {
    try {
      await db.query(
        `UPDATE sms_log SET estado = 'entregue', entregue_em = NOW()
          WHERE provider_id = $1`,
        [messageId]
      );
    } catch (e) { console.error('[Webhook Vonage]', e.message); }
  }
  res.status(200).send('OK');
});

// ─── 404 catch-all ───────────────────────────────────────────────────────────
app.use((_req, res) => res.status(404).json({ erro: 'Rota não encontrada.' }));

// ─── Error handler global ─────────────────────────────────────────────────────
app.use((err, _req, res, _next) => {
  console.error('[Erro global]', err.message);
  res.status(500).json({ erro: 'Erro interno do servidor.' });
});

// ─── Start ────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log('\n🌸  Lumière Beauté API');
  console.log(`    http://localhost:${PORT}/api/health\n`);
});

module.exports = app;
