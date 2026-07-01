// routes/clientes.js — CRM de clientes
const express = require('express');
const router  = express.Router();
const db      = require('../db');

// ── GET /api/clientes ─────────────────────────────────────────────────────────
router.get('/', async (req, res) => {
  const { q, order = 'nome' } = req.query;
  const ordens = { nome: 'nome', gasto: 'total_gasto DESC', visitas: 'total_visitas DESC', recente: 'ultima_visita DESC' };
  const orderBy = ordens[order] || 'nome';

  try {
    const { rows } = await db.query(`
      SELECT * FROM v_estatisticas_clientes
      WHERE ($1::TEXT IS NULL
             OR unaccent(nome_completo)  ILIKE '%' || unaccent($1) || '%'
             OR telemovel                ILIKE '%' || $1 || '%'
             OR email                   ILIKE '%' || $1 || '%')
      ORDER BY ${orderBy}
      LIMIT 80
    `, [q || null]);
    res.json(rows);
  } catch (e) {
    console.error('[GET /clientes]', e.message);
    res.status(500).json({ erro: 'Erro ao carregar clientes.' });
  }
});

// ── GET /api/clientes/:id ─────────────────────────────────────────────────────
router.get('/:id', async (req, res) => {
  try {
    const [{ rows: [cliente] }, { rows: historico }, { rows: sms }] = await Promise.all([
      db.query(`SELECT * FROM v_estatisticas_clientes WHERE id = $1`, [req.params.id]),
      db.query(`SELECT * FROM v_marcacoes WHERE cliente_id = $1 ORDER BY inicio DESC LIMIT 30`, [req.params.id]),
      db.query(`SELECT tipo, estado, mensagem, enviado_em FROM sms_log
                WHERE cliente_id = $1 ORDER BY criado_em DESC LIMIT 20`, [req.params.id]),
    ]);

    if (!cliente) return res.status(404).json({ erro: 'Cliente não encontrado.' });
    res.json({ ...cliente, historico, sms });
  } catch (e) {
    res.status(500).json({ erro: 'Erro ao carregar cliente.' });
  }
});

// ── POST /api/clientes ────────────────────────────────────────────────────────
router.post('/', async (req, res) => {
  const { nome, apelido, telemovel, email, data_nascimento,
          notas_internas, alergias, como_conheceu, receber_sms } = req.body;

  if (!nome || !telemovel) {
    return res.status(400).json({ erro: 'Nome e telemóvel são obrigatórios.' });
  }
  try {
    const { rows: [c] } = await db.query(`
      INSERT INTO clientes
        (nome, apelido, telemovel, email, data_nascimento,
         notas_internas, alergias, como_conheceu, receber_sms, consentimento_rgpd)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,TRUE)
      RETURNING id
    `, [nome, apelido || null, telemovel, email || null, data_nascimento || null,
        notas_internas || null, alergias || null, como_conheceu || null,
        receber_sms !== false]);

    res.status(201).json({ id: c.id });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ erro: 'Telemóvel ou email já registado.' });
    res.status(500).json({ erro: e.message });
  }
});

// ── PUT /api/clientes/:id ─────────────────────────────────────────────────────
router.put('/:id', async (req, res) => {
  const { nome, apelido, telemovel, email, data_nascimento,
          notas_internas, alergias, receber_sms, receber_email } = req.body;
  try {
    await db.query(`
      UPDATE clientes SET
        nome             = COALESCE($1,  nome),
        apelido          = COALESCE($2,  apelido),
        telemovel        = COALESCE($3,  telemovel),
        email            = COALESCE($4,  email),
        data_nascimento  = COALESCE($5,  data_nascimento),
        notas_internas   = COALESCE($6,  notas_internas),
        alergias         = COALESCE($7,  alergias),
        receber_sms      = COALESCE($8,  receber_sms),
        receber_email    = COALESCE($9,  receber_email)
      WHERE id = $10
    `, [nome, apelido, telemovel, email, data_nascimento,
        notas_internas, alergias, receber_sms, receber_email, req.params.id]);
    res.json({ sucesso: true });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ erro: 'Telemóvel ou email já em uso.' });
    res.status(500).json({ erro: e.message });
  }
});

// ════════════════════════════════════════════════════════════════════════════
// routes/sms.js — Gestão de SMS (inline neste ficheiro para simplicidade)
// ════════════════════════════════════════════════════════════════════════════

const smsRouter = express.Router();

// ── GET /api/sms/log ──────────────────────────────────────────────────────────
smsRouter.get('/log', async (req, res) => {
  try {
    const { rows } = await db.query(`
      SELECT
        sl.id, sl.tipo, sl.estado, sl.mensagem,
        sl.numero_destino, sl.custo, sl.enviado_em, sl.entregue_em, sl.criado_em,
        c.nome || ' ' || COALESCE(c.apelido,'') AS cliente_nome,
        sl.marcacao_id
      FROM sms_log sl
      JOIN clientes c ON c.id = sl.cliente_id
      ORDER BY sl.criado_em DESC
      LIMIT 100
    `);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ erro: 'Erro ao carregar log SMS.' });
  }
});

// ── GET /api/sms/pendentes ────────────────────────────────────────────────────
// Para o worker de envio consultar
smsRouter.get('/pendentes', async (req, res) => {
  try {
    const { rows } = await db.query(`SELECT * FROM v_sms_para_enviar LIMIT 50`);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ erro: 'Erro ao carregar SMS pendentes.' });
  }
});

// ── POST /api/sms/marcar-enviado/:id ─────────────────────────────────────────
// O worker chama esta rota após envio bem-sucedido
smsRouter.post('/marcar-enviado/:id', async (req, res) => {
  const { provider_id, custo } = req.body;
  try {
    await db.query(`
      UPDATE sms_log
         SET estado = 'enviado', provider_id = $1, custo = $2, enviado_em = NOW()
       WHERE id = $3
    `, [provider_id || null, custo || null, req.params.id]);
    res.json({ sucesso: true });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ── POST /api/sms/marcar-entregue/:id ────────────────────────────────────────
// Callback do Vonage (webhook de delivery receipt)
smsRouter.post('/marcar-entregue/:id', async (req, res) => {
  try {
    await db.query(`
      UPDATE sms_log SET estado = 'entregue', entregue_em = NOW()
       WHERE provider_id = $1
    `, [req.params.id]);
    res.json({ sucesso: true });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ── POST /api/sms/manual ──────────────────────────────────────────────────────
// Enviar SMS manual a um cliente específico
smsRouter.post('/manual', async (req, res) => {
  const { cliente_id, mensagem } = req.body;
  if (!cliente_id || !mensagem) {
    return res.status(400).json({ erro: 'cliente_id e mensagem são obrigatórios.' });
  }
  try {
    const { rows: [c] } = await db.query(
      `SELECT telemovel, receber_sms FROM clientes WHERE id = $1`,
      [cliente_id]
    );
    if (!c) return res.status(404).json({ erro: 'Cliente não encontrado.' });
    if (!c.receber_sms) return res.status(400).json({ erro: 'Cliente não aceita SMS.' });

    const { rows: [log] } = await db.query(`
      INSERT INTO sms_log (cliente_id, numero_destino, tipo, mensagem, estado)
      VALUES ($1, $2, 'manual', $3, 'pendente')
      RETURNING id
    `, [cliente_id, c.telemovel, mensagem]);

    res.status(201).json({ id: log.id, mensagem: 'SMS agendado para envio.' });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ── GET /api/sms/estatisticas ─────────────────────────────────────────────────
smsRouter.get('/estatisticas', async (req, res) => {
  try {
    const { rows: [stats] } = await db.query(`
      SELECT
        COUNT(*) FILTER (WHERE estado IN ('enviado','entregue'))
          AS total_enviados,
        COUNT(*) FILTER (WHERE estado = 'entregue')
          AS total_entregues,
        COUNT(*) FILTER (WHERE estado = 'falhou')
          AS total_falhados,
        COUNT(*) FILTER (WHERE estado = 'pendente')
          AS total_pendentes,
        ROUND(COUNT(*) FILTER (WHERE estado = 'entregue') * 100.0
          / NULLIF(COUNT(*) FILTER (WHERE estado IN ('enviado','entregue')), 0), 1)
          AS taxa_entrega_pct,
        COALESCE(SUM(custo), 0)  AS custo_total,
        COUNT(*) FILTER (
          WHERE DATE(criado_em AT TIME ZONE 'Europe/Lisbon') = CURRENT_DATE
        ) AS enviados_hoje
      FROM sms_log
    `);
    res.json(stats);
  } catch (e) {
    res.status(500).json({ erro: 'Erro ao carregar estatísticas SMS.' });
  }
});

module.exports = { clientesRouter: router, smsRouter };
