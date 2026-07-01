// routes/publico.js — Rotas públicas (página de marcação dos clientes)
const express = require('express');
const router  = express.Router();
const db      = require('../db');

// ── GET /api/servicos ─────────────────────────────────────────────────────────
// Lista todos os serviços visíveis ao público, agrupados por categoria
router.get('/servicos', async (req, res) => {
  try {
    const { rows } = await db.query(`
      SELECT
        s.id,
        s.nome,
        s.descricao,
        s.duracao_minutos,
        COALESCE(s.preco_promocional, s.preco)  AS preco,
        s.preco                                  AS preco_normal,
        s.preco_promocional,
        (s.preco_promocional IS NOT NULL)        AS em_promocao,
        c.nome     AS categoria,
        c.icone    AS categoria_icone,
        c.cor_hex  AS categoria_cor,
        c.ordem    AS categoria_ordem
      FROM servicos s
      JOIN categorias_servico c ON c.id = s.categoria_id
      WHERE s.ativo = TRUE AND s.visivel_publico = TRUE
      ORDER BY c.ordem, s.ordem
    `);
    res.json(rows);
  } catch (e) {
    console.error('[GET /servicos]', e.message);
    res.status(500).json({ erro: 'Erro ao carregar serviços.' });
  }
});

// ── GET /api/disponibilidade ──────────────────────────────────────────────────
// Devolve slots livres e ocupados para um dado dia + serviço
// Query params: data (YYYY-MM-DD), servico_id, colaboradora_id (opcional)
router.get('/disponibilidade', async (req, res) => {
  const { data, servico_id, colaboradora_id } = req.query;

  if (!data || !servico_id) {
    return res.status(400).json({ erro: 'Parâmetros obrigatórios: data, servico_id' });
  }

  // Verificar se a data não é no passado
  const diaReq = new Date(data);
  diaReq.setHours(23, 59, 59);
  if (diaReq < new Date()) {
    return res.status(400).json({ erro: 'Não é possível marcar em datas passadas.' });
  }

  try {
    // Duração total do serviço (tratamento + limpeza)
    const { rows: [srv] } = await db.query(
      `SELECT duracao_minutos,
              COALESCE(intervalo_prep,0)    AS prep,
              COALESCE(intervalo_limpeza,10) AS limpeza
         FROM servicos WHERE id = $1`,
      [servico_id]
    );
    if (!srv) return res.status(404).json({ erro: 'Serviço não encontrado.' });

    const duracaoTotal = srv.duracao_minutos + srv.limpeza;

    // Config da clínica
    const { rows: config } = await db.query(
      `SELECT valor FROM configuracoes_clinica WHERE chave IN ('hora_abertura','hora_fecho','antecedencia_min_horas')`
    );
    const cfg = Object.fromEntries(config.map(r => [r.chave, r.valor]));
    const abertura = cfg.hora_abertura || '09:00';
    const fecho    = cfg.hora_fecho    || '19:00';
    const minHoras = parseInt(cfg.antecedencia_min_horas || '2', 10);

    const colaboradoraClause = colaboradora_id
      ? 'AND m.colaboradora_id = $4'
      : '';
    const queryParams = colaboradora_id
      ? [data, duracaoTotal, servico_id, colaboradora_id]
      : [data, duracaoTotal, servico_id];

    const { rows: slots } = await db.query(`
      WITH serie AS (
        SELECT generate_series(
          ($1::DATE + ${ `'${abertura}'` }::TIME)::TIMESTAMPTZ,
          ($1::DATE + ${ `'${fecho}'`   }::TIME)::TIMESTAMPTZ - ($2 || ' minutes')::INTERVAL,
          '30 minutes'::INTERVAL
        ) AS slot_ts
      ),
      bloqueios AS (
        SELECT data_inicio, data_fim FROM bloqueios_agenda
        WHERE ($1::DATE BETWEEN DATE(data_inicio) AND DATE(data_fim))
          AND (colaboradora_id IS NULL ${colaboradora_id ? 'OR colaboradora_id = $4' : ''})
      ),
      ocupados AS (
        SELECT m.inicio, m.fim
          FROM marcacoes m
         WHERE DATE(m.inicio AT TIME ZONE 'Europe/Lisbon') = $1::DATE
           AND m.estado NOT IN ('cancelada','falta')
           ${colaboradoraClause}
      )
      SELECT
        TO_CHAR(slot_ts AT TIME ZONE 'Europe/Lisbon', 'HH24:MI') AS slot,
        slot_ts,
        CASE
          WHEN slot_ts < NOW() + (${ minHoras } * INTERVAL '1 hour') THEN 'passado'
          WHEN EXISTS (SELECT 1 FROM bloqueios)                       THEN 'bloqueado'
          WHEN EXISTS (
            SELECT 1 FROM ocupados o
            WHERE tstzrange(o.inicio, o.fim) &&
                  tstzrange(slot_ts, slot_ts + ($2 || ' minutes')::INTERVAL)
          )                                                           THEN 'ocupado'
          ELSE 'livre'
        END AS estado
      FROM serie
      ORDER BY slot_ts
    `, queryParams);

    res.json({ data, servico_id, slots });
  } catch (e) {
    console.error('[GET /disponibilidade]', e.message);
    res.status(500).json({ erro: 'Erro ao verificar disponibilidade.' });
  }
});

// ── POST /api/marcacoes/publica ───────────────────────────────────────────────
// Cria nova marcação a partir da página pública
router.post('/marcacoes/publica', async (req, res) => {
  const {
    nome, apelido, telemovel, email,
    servico_id, colaboradora_id,
    data, hora,
    notas, como_conheceu
  } = req.body;

  // Validação básica
  const faltam = ['nome','telemovel','servico_id','data','hora']
    .filter(f => !req.body[f]);
  if (faltam.length) {
    return res.status(400).json({ erro: `Campos obrigatórios em falta: ${faltam.join(', ')}` });
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    // Upsert cliente (evita duplicados por telemóvel)
    const { rows: [cliente] } = await client.query(`
      INSERT INTO clientes
        (nome, apelido, telemovel, email, como_conheceu, consentimento_rgpd, data_consentimento)
      VALUES ($1,$2,$3,$4,$5,TRUE,NOW())
      ON CONFLICT (telemovel) DO UPDATE SET
        nome          = EXCLUDED.nome,
        email         = COALESCE(EXCLUDED.email, clientes.email),
        atualizado_em = NOW()
      RETURNING id
    `, [nome, apelido || null, telemovel, email || null, como_conheceu || 'online']);

    // Criar marcação — o trigger calcula o 'fim' e verifica conflitos
    const inicio = `${data}T${hora}:00`;
    const { rows: [marcacao] } = await client.query(`
      INSERT INTO marcacoes
        (cliente_id, servico_id, colaboradora_id, inicio, estado, origem, notas_cliente)
      VALUES ($1, $2, $3, $4::TIMESTAMPTZ, 'pendente', 'online', $5)
      RETURNING id, uuid, inicio, fim
    `, [cliente.id, servico_id, colaboradora_id || null, inicio, notas || null]);

    // Gerar SMS (confirmação + lembretes no log, prontos para o worker enviar)
    await client.query('SELECT fn_agendar_sms_marcacao($1)', [marcacao.id]);

    await client.query('COMMIT');

    res.status(201).json({
      sucesso:    true,
      marcacao_id: marcacao.id,
      uuid:       marcacao.uuid,
      inicio:     marcacao.inicio,
      fim:        marcacao.fim,
      mensagem:   `Marcação confirmada! Receberá SMS de confirmação para ${telemovel}.`
    });

  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[POST /marcacoes/publica]', e.message);

    if (e.message.includes('Conflito')) {
      return res.status(409).json({ erro: 'Horário já ocupado. Escolha outro horário.' });
    }
    res.status(500).json({ erro: 'Erro ao criar marcação. Tente novamente.' });
  } finally {
    client.release();
  }
});

// ── POST /api/cancelar/:uuid ──────────────────────────────────────────────────
// Cancela marcação via link do SMS (sem autenticação)
router.post('/cancelar/:uuid', async (req, res) => {
  const { motivo } = req.body;
  try {
    const { rows: [resultado] } = await db.query(
      `SELECT * FROM fn_cancelar_por_uuid($1::UUID, $2)`,
      [req.params.uuid, motivo || 'Cancelado pelo cliente']
    );
    const status = resultado.sucesso ? 200 : 400;
    res.status(status).json(resultado);
  } catch (e) {
    console.error('[POST /cancelar]', e.message);
    res.status(500).json({ erro: 'Erro ao cancelar marcação.' });
  }
});

// ── GET /api/info ─────────────────────────────────────────────────────────────
// Informação pública da clínica
router.get('/info', async (req, res) => {
  try {
    const { rows } = await db.query(`
      SELECT chave, valor FROM configuracoes_clinica
      WHERE chave IN (
        'nome_clinica','telemovel_clinica','email_clinica',
        'morada_clinica','hora_abertura','hora_fecho',
        'dias_funcionamento','instagram','site_clinica'
      )
    `);
    const info = Object.fromEntries(rows.map(r => [r.chave, r.valor]));
    res.json(info);
  } catch (e) {
    res.status(500).json({ erro: 'Erro ao carregar informações.' });
  }
});

module.exports = router;
