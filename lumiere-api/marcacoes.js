// routes/marcacoes.js — Gestão de marcações (dashboard interno)
const express = require('express');
const router  = express.Router();
const db      = require('../db');

// ── GET /api/marcacoes ────────────────────────────────────────────────────────
// Filtros opcionais: estado, cliente_id, data_inicio, data_fim, colaboradora_id
router.get('/', async (req, res) => {
  const { estado, cliente_id, data_inicio, data_fim, colaboradora_id, q } = req.query;
  try {
    const { rows } = await db.query(`
      SELECT * FROM v_marcacoes
      WHERE ($1::TEXT    IS NULL OR estado          = $1)
        AND ($2::INTEGER IS NULL OR cliente_id      = $2)
        AND ($3::DATE    IS NULL OR DATE(inicio)   >= $3::DATE)
        AND ($4::DATE    IS NULL OR DATE(inicio)   <= $4::DATE)
        AND ($5::INTEGER IS NULL OR colaboradora_id = $5)
        AND ($6::TEXT    IS NULL
             OR cliente_nome_completo ILIKE '%' || $6 || '%'
             OR servico_nome          ILIKE '%' || $6 || '%')
      ORDER BY inicio DESC
      LIMIT 200
    `, [
      estado         || null,
      cliente_id     ? parseInt(cliente_id)     : null,
      data_inicio    || null,
      data_fim       || null,
      colaboradora_id? parseInt(colaboradora_id): null,
      q              || null,
    ]);
    res.json(rows);
  } catch (e) {
    console.error('[GET /marcacoes]', e.message);
    res.status(500).json({ erro: 'Erro ao carregar marcações.' });
  }
});

// ── GET /api/marcacoes/calendario ────────────────────────────────────────────
// Vista semanal para o calendário
router.get('/calendario', async (req, res) => {
  const { inicio, fim } = req.query;
  if (!inicio || !fim) {
    return res.status(400).json({ erro: 'Parâmetros obrigatórios: inicio, fim' });
  }
  try {
    const { rows } = await db.query(`
      SELECT
        id, uuid, inicio, fim, estado,
        cliente_nome_completo, cliente_telemovel,
        servico_nome, duracao_minutos, preco,
        colaboradora_id, colaboradora_nome, colaboradora_cor,
        estado_pagamento
      FROM v_marcacoes
      WHERE inicio BETWEEN $1::TIMESTAMPTZ AND $2::TIMESTAMPTZ
        AND estado NOT IN ('cancelada','falta')
      ORDER BY inicio, colaboradora_id
    `, [inicio, fim]);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ erro: 'Erro ao carregar calendário.' });
  }
});

// ── GET /api/marcacoes/:id ────────────────────────────────────────────────────
router.get('/:id', async (req, res) => {
  try {
    const { rows: [m] } = await db.query(
      `SELECT * FROM v_marcacoes WHERE id = $1`,
      [req.params.id]
    );
    if (!m) return res.status(404).json({ erro: 'Marcação não encontrada.' });

    // SMS relacionados
    const { rows: sms } = await db.query(
      `SELECT tipo, estado, enviado_em, entregue_em FROM sms_log
        WHERE marcacao_id = $1 ORDER BY criado_em`,
      [req.params.id]
    );

    res.json({ ...m, sms });
  } catch (e) {
    res.status(500).json({ erro: 'Erro ao carregar marcação.' });
  }
});

// ── POST /api/marcacoes ───────────────────────────────────────────────────────
// Criar marcação manualmente (pela dona, via dashboard)
router.post('/', async (req, res) => {
  const {
    cliente_id, servico_id, colaboradora_id,
    inicio, notas_internas, origem
  } = req.body;

  if (!cliente_id || !servico_id || !inicio) {
    return res.status(400).json({ erro: 'cliente_id, servico_id e inicio são obrigatórios.' });
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    const { rows: [m] } = await client.query(`
      INSERT INTO marcacoes
        (cliente_id, servico_id, colaboradora_id, inicio, estado, origem, notas_internas)
      VALUES ($1, $2, $3, $4::TIMESTAMPTZ, 'confirmada', $5, $6)
      RETURNING id, uuid, inicio, fim
    `, [
      cliente_id, servico_id, colaboradora_id || null,
      inicio, origem || 'telefone', notas_internas || null
    ]);

    await client.query('SELECT fn_agendar_sms_marcacao($1)', [m.id]);
    await client.query('COMMIT');

    res.status(201).json({ sucesso: true, marcacao_id: m.id, uuid: m.uuid, inicio: m.inicio, fim: m.fim });
  } catch (e) {
    await client.query('ROLLBACK');
    if (e.message.includes('Conflito')) {
      return res.status(409).json({ erro: 'Conflito de agenda: horário já ocupado.' });
    }
    res.status(500).json({ erro: e.message });
  } finally { client.release(); }
});

// ── PUT /api/marcacoes/:id/confirmar ─────────────────────────────────────────
router.put('/:id/confirmar', async (req, res) => {
  try {
    const { rows: [m] } = await db.query(`
      UPDATE marcacoes
         SET estado = 'confirmada', confirmada_em = NOW()
       WHERE id = $1 AND estado = 'pendente'
      RETURNING id, estado
    `, [req.params.id]);

    if (!m) return res.status(400).json({ erro: 'Marcação já confirmada ou não existe.' });
    res.json({ sucesso: true, estado: m.estado });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ── PUT /api/marcacoes/:id/concluir ──────────────────────────────────────────
router.put('/:id/concluir', async (req, res) => {
  const { metodo_pagamento } = req.body;
  const client = await db.connect();
  try {
    await client.query('BEGIN');

    const { rows: [m] } = await client.query(`
      UPDATE marcacoes SET estado = 'concluida'
       WHERE id = $1 AND estado IN ('confirmada','pendente')
      RETURNING id
    `, [req.params.id]);

    if (!m) {
      await client.query('ROLLBACK');
      return res.status(400).json({ erro: 'Marcação não pode ser concluída.' });
    }

    if (metodo_pagamento) {
      await client.query(`
        UPDATE pagamentos
           SET estado = 'pago', metodo = $1::metodo_pagamento, pago_em = NOW()
         WHERE marcacao_id = $2 AND estado = 'pendente'
      `, [metodo_pagamento, req.params.id]);
    }

    await client.query('COMMIT');
    res.json({ sucesso: true });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ erro: e.message });
  } finally { client.release(); }
});

// ── PUT /api/marcacoes/:id/cancelar ──────────────────────────────────────────
router.put('/:id/cancelar', async (req, res) => {
  const { motivo } = req.body;
  try {
    const { rows: [m] } = await db.query(`
      UPDATE marcacoes
         SET estado = 'cancelada', cancelada_em = NOW(),
             motivo_cancelamento = $1
       WHERE id = $2 AND estado NOT IN ('cancelada','concluida','falta')
      RETURNING id
    `, [motivo || 'Cancelado pela clínica', req.params.id]);

    if (!m) return res.status(400).json({ erro: 'Marcação não pode ser cancelada.' });

    // SMS de cancelamento
    await db.query(`
      INSERT INTO sms_log (marcacao_id, cliente_id, numero_destino, tipo, mensagem, estado)
      SELECT $1, m.cliente_id, c.telemovel, 'cancelamento',
             fn_gerar_sms('cancelamento', $1), 'pendente'
        FROM marcacoes m JOIN clientes c ON c.id = m.cliente_id
       WHERE m.id = $1 AND c.receber_sms = TRUE
    `, [req.params.id]);

    res.json({ sucesso: true });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ── PUT /api/marcacoes/:id/falta ──────────────────────────────────────────────
router.put('/:id/falta', async (req, res) => {
  try {
    await db.query(
      `UPDATE marcacoes SET estado = 'falta' WHERE id = $1`,
      [req.params.id]
    );
    res.json({ sucesso: true });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ── PUT /api/marcacoes/:id ────────────────────────────────────────────────────
// Editar notas/colaboradora (campos permitidos)
router.put('/:id', async (req, res) => {
  const { notas_internas, notas_cliente, colaboradora_id } = req.body;
  try {
    await db.query(`
      UPDATE marcacoes SET
        notas_internas  = COALESCE($1, notas_internas),
        notas_cliente   = COALESCE($2, notas_cliente),
        colaboradora_id = COALESCE($3, colaboradora_id)
      WHERE id = $4
    `, [notas_internas, notas_cliente, colaboradora_id, req.params.id]);
    res.json({ sucesso: true });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

module.exports = router;
