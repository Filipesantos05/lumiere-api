// routes/dashboard.js — Dashboard interno (protegido)
const express = require('express');
const router  = express.Router();
const db      = require('../db');

// ── GET /api/dashboard/kpis ───────────────────────────────────────────────────
router.get('/kpis', async (req, res) => {
  try {
    const [{ rows: [hoje] }, { rows: [mes] }, { rows: [sms] }, { rows: [clientes] }] =
      await Promise.all([
        db.query(`SELECT * FROM v_kpis_hoje`),
        db.query(`SELECT * FROM v_kpis_mes
                  WHERE mes = DATE_TRUNC('month', NOW())`),
        db.query(`SELECT
                    COUNT(*) FILTER (WHERE estado IN ('enviado','entregue')) AS enviados_hoje,
                    COUNT(*) FILTER (WHERE estado = 'falhou')                AS falhados_hoje
                  FROM sms_log
                  WHERE DATE(criado_em AT TIME ZONE 'Europe/Lisbon') = CURRENT_DATE`),
        db.query(`SELECT COUNT(*) AS novos_mes
                  FROM clientes
                  WHERE DATE_TRUNC('month', criado_em) = DATE_TRUNC('month', NOW())`),
      ]);

    res.json({
      ...hoje,
      ...mes,
      sms_enviados_hoje: parseInt(sms.enviados_hoje || 0),
      sms_falhados_hoje: parseInt(sms.falhados_hoje || 0),
      clientes_novos_mes: parseInt(clientes.novos_mes || 0),
    });
  } catch (e) {
    console.error('[GET /dashboard/kpis]', e.message);
    res.status(500).json({ erro: 'Erro ao carregar KPIs.' });
  }
});

// ── GET /api/dashboard/hoje ───────────────────────────────────────────────────
router.get('/hoje', async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT * FROM v_marcacoes_hoje ORDER BY inicio`
    );
    res.json(rows);
  } catch (e) {
    console.error('[GET /dashboard/hoje]', e.message);
    res.status(500).json({ erro: 'Erro ao carregar agenda de hoje.' });
  }
});

// ── GET /api/dashboard/proximas ───────────────────────────────────────────────
router.get('/proximas', async (req, res) => {
  const limite = Math.min(parseInt(req.query.limite || '10', 10), 50);
  try {
    const { rows } = await db.query(
      `SELECT * FROM v_proximas_marcacoes LIMIT $1`,
      [limite]
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ erro: 'Erro ao carregar próximas marcações.' });
  }
});

// ── GET /api/dashboard/semana ─────────────────────────────────────────────────
router.get('/semana', async (req, res) => {
  try {
    const { rows: servicos } = await db.query(`
      SELECT s.nome, COUNT(m.id) AS total,
             SUM(COALESCE(s.preco_promocional, s.preco)) AS receita
        FROM marcacoes m
        JOIN servicos s ON s.id = m.servico_id
       WHERE m.inicio >= DATE_TRUNC('week', NOW())
         AND m.inicio < DATE_TRUNC('week', NOW()) + INTERVAL '7 days'
         AND m.estado NOT IN ('cancelada','falta')
       GROUP BY s.nome
       ORDER BY total DESC
       LIMIT 5
    `);

    const { rows: porDia } = await db.query(`
      SELECT
        TO_CHAR(inicio AT TIME ZONE 'Europe/Lisbon', 'YYYY-MM-DD') AS dia,
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE estado = 'concluida') AS concluidas
      FROM marcacoes
      WHERE inicio >= DATE_TRUNC('week', NOW())
        AND inicio < DATE_TRUNC('week', NOW()) + INTERVAL '7 days'
        AND estado NOT IN ('cancelada','falta')
      GROUP BY 1 ORDER BY 1
    `);

    res.json({ servicos, porDia });
  } catch (e) {
    res.status(500).json({ erro: 'Erro ao carregar dados da semana.' });
  }
});

// ── GET /api/relatorios/mensal ────────────────────────────────────────────────
router.get('/relatorios/mensal', async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT * FROM v_kpis_mes ORDER BY mes DESC LIMIT 12`
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ erro: 'Erro ao carregar relatório mensal.' });
  }
});

// ── GET /api/relatorios/servicos-top ─────────────────────────────────────────
router.get('/relatorios/servicos-top', async (req, res) => {
  const { mes } = req.query; // formato YYYY-MM-DD
  try {
    const { rows } = await db.query(`
      SELECT s.nome, COUNT(m.id) AS marcacoes,
             SUM(COALESCE(s.preco_promocional, s.preco)) AS receita,
             ROUND(COUNT(m.id) * 100.0 / SUM(COUNT(m.id)) OVER(), 1) AS quota_pct
        FROM marcacoes m
        JOIN servicos s ON s.id = m.servico_id
       WHERE DATE_TRUNC('month', m.inicio) =
             COALESCE($1::DATE, DATE_TRUNC('month', NOW()))
         AND m.estado NOT IN ('cancelada','falta')
       GROUP BY s.nome
       ORDER BY receita DESC
       LIMIT 10
    `, [mes || null]);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ erro: 'Erro ao carregar top de serviços.' });
  }
});

module.exports = router;
