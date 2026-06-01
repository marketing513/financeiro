require('dotenv').config({ path: '/opt/contasimples/.env' })
const express = require('express')
const cors = require('cors')
const fs = require('fs')
const path = require('path')
const { createClient } = require('@supabase/supabase-js')

const app = express()
app.use(cors())
app.use(express.json())

const BASE_URL = 'https://api.contasimples.com'
const API_KEY = process.env.CS_API_KEY
const API_SECRET = process.env.CS_API_SECRET
const NOTIF_URL = process.env.FINANCEIRO_NOTIF_URL || 'http://127.0.0.1:3001/notificar'

// Supabase: usa service_role se disponível, senão anon (pode ter RLS bloqueando insert)
const SUPABASE_WRITE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)
const supabaseWrite = createClient(process.env.SUPABASE_URL, SUPABASE_WRITE_KEY)

// Fallback: arquivo local para quando Supabase rejeitar por RLS
const LOCAL_DB = path.join(__dirname, 'lancamentos.json')
function readLocal() {
  try { return JSON.parse(fs.readFileSync(LOCAL_DB, 'utf8')) } catch { return [] }
}
function writeLocal(records) {
  fs.writeFileSync(LOCAL_DB, JSON.stringify(records, null, 2))
}

// ── Token ContaSimples ─────────────────────────────────────────────────────
let tokenCache = { access_token: null, expires_at: 0 }

async function getToken() {
  if (tokenCache.access_token && Date.now() < tokenCache.expires_at - 60000) {
    return tokenCache.access_token
  }
  const creds = Buffer.from(`${API_KEY}:${API_SECRET}`).toString('base64')
  const res = await fetch(`${BASE_URL}/oauth/v1/access-token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Authorization': `Basic ${creds}` },
    body: 'grant_type=client_credentials'
  })
  if (!res.ok) throw new Error(`Auth failed: ${res.status} - ${await res.text()}`)
  const data = await res.json()
  tokenCache.access_token = data.access_token
  tokenCache.expires_at = Date.now() + (data.expires_in * 1000)
  return data.access_token
}

async function csGet(path, query = {}) {
  const token = await getToken()
  const params = new URLSearchParams(query).toString()
  const url = `${BASE_URL}${path}${params ? '?' + params : ''}`
  const res = await fetch(url, { headers: { 'Authorization': `Bearer ${token}` } })
  if (!res.ok) throw new Error(`API error ${res.status}: ${await res.text()}`)
  return res.json()
}

// ── Notificar financeiro-bot ───────────────────────────────────────────────
async function notificarFinanceiro(gasto) {
  try {
    await fetch(NOTIF_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(gasto)
    })
  } catch (e) {
    console.warn('[notif] Falha ao notificar:', e.message)
  }
}

// ── Busca URL do comprovante no ContaSimples ──────────────────────────────
// O endpoint retorna HTTP 303 redirect para o arquivo binário.
// fetch segue o redirect e tenta parsear binário como JSON — quebrando.
// Solução: redirect: 'manual' para capturar a URL antes de seguir.
async function fetchAttachmentUrl(contentPath) {
  const token = await getToken()
  const res = await fetch(`${BASE_URL}${contentPath}`, {
    headers: { 'Authorization': `Bearer ${token}` },
    redirect: 'manual'
  })
  // 303/302: URL está no header location
  if (res.status === 303 || res.status === 302 || res.status === 301) {
    return res.headers.get('location') || null
  }
  // 200: tenta JSON (fallback)
  if (res.ok) {
    try {
      const data = await res.json()
      return data.url || data.downloadUrl || data.contentUrl || null
    } catch { return null }
  }
  return null
}

async function fetchComprovante(attachments, txId, showReceipt) {
  if (attachments && attachments.length) {
    try {
      const results = await Promise.all(
        attachments.slice(0, 4).map(async att => {
          const contentPath = att._links?.content?.href || `/attachments/v1/content/${att.id}`
          const url = await fetchAttachmentUrl(contentPath)
          return { url, nome: att.name || att.filename || `comprovante_${att.id}` }
        })
      )
      const validos = results.filter(r => r.url)
      if (validos.length) {
        return {
          url: validos[0].url,
          nome: validos[0].nome,
          extras: validos.slice(1).map(r => ({ url: r.url, nome: r.nome }))
        }
      }
    } catch (e) {
      console.warn('[comprovante] Falha ao buscar attachments:', e.message)
    }
  }

  // Tenta endpoint de receipt para PIX (showReceipt: true)
  if (showReceipt && txId) {
    try {
      const url = await fetchAttachmentUrl(`/statements/v1/banking/receipts/${txId}`)
      if (url) return { url, nome: `comprovante_pix_${txId}.pdf`, extras: [] }
    } catch (e) {
      console.warn('[comprovante] receipt endpoint indisponível:', e.message)
    }
  }

  return { url: null, nome: null, extras: [] }
}

// ── ContaSimples endpoints ─────────────────────────────────────────────────
app.get('/health', (req, res) => res.json({ ok: true, env: 'sandbox' }))

app.get('/token', async (req, res) => {
  try {
    await getToken()
    res.json({ ok: true, expires_at: new Date(tokenCache.expires_at).toISOString(), token_preview: tokenCache.access_token.slice(0, 20) + '...' })
  } catch (e) { res.status(500).json({ ok: false, error: e.message }) }
})

// Normaliza transação ContaSimples para formato padrão do nosso front
function normalizeTx(tx) {
  // Status
  const statusMap = { PROCESSED: 'POSTED', AUTHORIZED: 'POSTED', PENDING: 'PENDING', CANCELLED: 'CANCELED', CANCELED: 'CANCELED' }
  const status = statusMap[tx.statusDescription] || (tx.status === 2 ? 'POSTED' : 'PENDING')

  // Valor com sinal: tipos "_IN" ou "CREDIT" são positivos, o resto negativo
  const subType = tx.transactionType?.subType || ''
  const isEntrada = subType.endsWith('_IN') || subType.includes('CREDIT') || subType.includes('DEPOSIT_IN')
  const raw = Math.abs(tx.brlAmount ?? tx.totalTransactionAmount ?? tx.amount ?? 0)
  const amount = isEntrada ? raw : -raw

  return {
    id: String(tx.id),
    description: tx.description || tx.sourceDestinationName || tx.transactionType?.description || '',
    amount,
    status,
    transactionDate: tx.transactionDate,
    category: tx.category?.id && tx.category.id !== 'null'
      ? { id: String(tx.category.id), name: tx.category.description }
      : tx.customCategory
        ? { id: String(tx.customCategory.id), name: tx.customCategory.name }
        : null,
    attachments: tx.attachments || [],
    sourceDestinationName: tx.sourceDestinationName,
    transactionType: tx.transactionType?.description,
    showReceipt: tx.showReceipt,
  }
}

app.get('/statement', async (req, res) => {
  try {
    const { startDate, endDate, limit = 50, accountId, sorting = 'transactionDate:DESC', nextPageStartKey } = req.query
    const params = { limit, sorting }
    if (startDate) params.startDate = startDate
    if (endDate) params.endDate = endDate
    if (accountId) params.accountId = accountId
    if (nextPageStartKey) params.nextPageStartKey = nextPageStartKey
    const data = await csGet('/statements/v1/banking', params)
    const transactions = (data.transactions || []).map(normalizeTx)
    res.json({ transactions, nextPageStartKey: data.nextPageStartKey })
  } catch (e) { res.status(500).json({ ok: false, error: e.message }) }
})

function normalizeCCTx(tx) {
  const statusMap = { PROCESSED: 'POSTED', PENDING: 'PENDING', CANCELLED: 'CANCELED', CANCELED: 'CANCELED', REVERSED: 'CANCELED' }
  const status = statusMap[tx.status] || 'PENDING'
  const amount = tx.operation === 'CASH_OUT' ? -(tx.amountBrl ?? 0) : (tx.amountBrl ?? 0)
  return {
    id: String(tx.id),
    description: (tx.merchant || tx.type || '').trim(),
    amount,
    status,
    transactionDate: tx.transactionDate,
    category: tx.category ? { id: String(tx.category.id), name: tx.category.name } : null,
    attachments: tx.attachments || [],
    showReceipt: false,
    transactionType: tx.type,
    card: tx.card ? { masked: tx.card.maskedNumber, name: tx.card.responsibleName } : null,
    isConciled: tx.isConciled,
  }
}

app.get('/statement/credit-card', async (req, res) => {
  try {
    const { startDate, endDate, limit = 50 } = req.query
    const params = { limit }
    if (startDate) params.startDate = startDate
    if (endDate) params.endDate = endDate
    const data = await csGet('/statements/v1/credit-card', params)
    const transactions = (data.transactions || []).map(normalizeCCTx)
    res.json({ transactions, nextPageStartKey: data.nextPageStartKey })
  } catch (e) { res.status(500).json({ ok: false, error: e.message }) }
})

app.get('/categories', async (req, res) => {
  try { res.json(await csGet('/categories/v1/categories')) }
  catch (e) { res.status(500).json({ ok: false, error: e.message }) }
})

app.get('/cards', async (req, res) => {
  try { res.json(await csGet('/credit-cards/v1/cards')) }
  catch (e) { res.status(500).json({ ok: false, error: e.message }) }
})

app.get('/users', async (req, res) => {
  try { res.json(await csGet('/users/v1/users')) }
  catch (e) { res.status(500).json({ ok: false, error: e.message }) }
})

app.get('/attachment/:id', async (req, res) => {
  try { res.json(await csGet(`/attachments/v1/content/${req.params.id}`)) }
  catch (e) { res.status(500).json({ ok: false, error: e.message }) }
})

// ── Financeiro / Supabase endpoints ───────────────────────────────────────

// Categorias do financeiro
app.get('/financeiro/categorias', async (req, res) => {
  try {
    const { data, error } = await supabase.from('categorias_gasto').select('id, nome').order('nome')
    if (error) throw error
    res.json(data)
  } catch (e) { res.status(500).json({ ok: false, error: e.message }) }
})

// Gastos já lançados
app.get('/financeiro/gastos', async (req, res) => {
  try {
    const { mes } = req.query
    let q = supabase.from('gastos').select('*, categoria:categorias_gasto(nome)').order('data', { ascending: false })
    if (mes) q = q.eq('mes_referencia', mes)
    const { data, error } = await q
    if (error) throw error
    res.json(data)
  } catch (e) { res.status(500).json({ ok: false, error: e.message }) }
})

// Lançar transação individual
app.post('/financeiro/lancar', async (req, res) => {
  try {
    const { transaction, categoria_id, override } = req.body
    if (!transaction) return res.status(400).json({ ok: false, error: 'transaction obrigatório' })

    const txDate = (transaction.transactionDate || transaction.date || '').split('T')[0]
    const mes_referencia = txDate ? txDate.slice(0, 7) : new Date().toISOString().slice(0, 7)
    const valor = Math.abs(transaction.amount || 0)
    const cs_id = transaction.id ? String(transaction.id) : null
    const descricao = `[CS] ${transaction.description || transaction.memo || 'Importado ContaSimples'}`
    const status = transaction.status === 'POSTED' ? 'pago' : 'pendente'

    // Verifica duplicata no local
    if (cs_id && !override) {
      const local = readLocal()
      const dup = local.find(r => r.cs_transaction_id === cs_id)
      if (dup) return res.json({ ok: false, duplicata: true, lancamento_id: dup.id, message: 'Transação já lançada' })
    }

    // Busca comprovante do PIX/transação no ContaSimples
    const comp = await fetchComprovante(transaction.attachments, cs_id, transaction.showReceipt)

    const gasto = {
      descricao,
      valor,
      status,
      data: txDate || null,
      mes_referencia,
      categoria_id: categoria_id || null,
      comprovante_url: comp.url,
      comprovante_nome: comp.nome,
      comprovante_extras: comp.extras.length ? comp.extras : null
    }

    let lancadoSupabase = false
    let insertedId = null

    // Tenta Supabase primeiro
    const { data: inserted, error } = await supabaseWrite.from('gastos').insert(gasto).select().single()
    if (!error && inserted) {
      lancadoSupabase = true
      insertedId = inserted.id
    } else if (error) {
      console.warn('[lancar] Supabase erro:', error.message)
    }

    // Salva local sempre
    const local = readLocal()
    const localRecord = {
      id: insertedId || `local-${Date.now()}`,
      cs_transaction_id: cs_id,
      lancado_at: new Date().toISOString(),
      supabase: lancadoSupabase,
      ...gasto,
      categoria_nome: transaction.category?.name || null
    }
    local.push(localRecord)
    writeLocal(local)

    // Notifica por email via financeiro-bot
    await notificarFinanceiro({ ...localRecord, categoria_nome: localRecord.categoria_nome })

    res.json({
      ok: true,
      lancado_supabase: lancadoSupabase,
      lancado_local: true,
      id: localRecord.id,
      aviso: lancadoSupabase ? null : 'Supabase bloqueado por RLS — adicione a service_role key ou crie uma policy de insert'
    })
  } catch (e) {
    console.error('[lancar]', e.message)
    res.status(500).json({ ok: false, error: e.message })
  }
})

// Lançar vários de uma vez
app.post('/financeiro/lancar-lote', async (req, res) => {
  try {
    const { transactions, categoria_id } = req.body
    if (!Array.isArray(transactions) || !transactions.length)
      return res.status(400).json({ ok: false, error: 'transactions[] obrigatório' })

    const local = readLocal()
    const results = []

    for (const tx of transactions) {
      try {
        const txDate = (tx.transactionDate || tx.date || '').split('T')[0]
        const mes_referencia = txDate ? txDate.slice(0, 7) : new Date().toISOString().slice(0, 7)
        const cs_id = tx.id ? String(tx.id) : null

        // Deduplicação local
        if (cs_id && local.find(r => r.cs_transaction_id === cs_id)) {
          results.push({ id: tx.id, ok: false, duplicata: true }); continue
        }

        // Busca comprovante do ContaSimples (PIX etc)
        const comp = await fetchComprovante(tx.attachments, cs_id, tx.showReceipt)

        const gasto = {
          descricao: `[CS] ${tx.description || tx.memo || 'Importado ContaSimples'}`,
          valor: Math.abs(tx.amount || 0),
          status: tx.status === 'POSTED' ? 'pago' : 'pendente',
          data: txDate || null,
          mes_referencia,
          categoria_id: categoria_id || null,
          comprovante_url: comp.url,
          comprovante_nome: comp.nome,
          comprovante_extras: comp.extras.length ? comp.extras : null
        }

        let insertedId = null
        const { data: inserted, error } = await supabaseWrite.from('gastos').insert(gasto).select().single()
        if (!error && inserted) insertedId = inserted.id

        const localRecord = {
          id: insertedId || `local-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          cs_transaction_id: cs_id,
          lancado_at: new Date().toISOString(),
          supabase: !!insertedId,
          ...gasto,
          categoria_nome: tx.category?.name || null
        }
        local.push(localRecord)

        await notificarFinanceiro({ ...localRecord })
        results.push({ id: tx.id, ok: true, lancamento_id: localRecord.id, supabase: !!insertedId })
      } catch (err) {
        results.push({ id: tx.id, ok: false, error: err.message })
      }
    }

    writeLocal(local)
    const lancados = results.filter(r => r.ok).length
    const falhas = results.filter(r => !r.ok && !r.duplicata).length
    const duplicatas = results.filter(r => r.duplicata).length
    const noSupabase = results.filter(r => r.ok && !r.supabase).length
    res.json({ ok: true, lancados, falhas, duplicatas, aviso: noSupabase > 0 ? `${noSupabase} lançamento(s) só no local (RLS Supabase)` : null, results })
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message })
  }
})

// Listar lançamentos locais
app.get('/financeiro/lancamentos-locais', (req, res) => {
  const { mes } = req.query
  let data = readLocal()
  if (mes) data = data.filter(r => r.mes_referencia === mes)
  res.json(data.reverse())
})

const PORT = process.env.PORT || 3002
app.listen(PORT, () => {
  console.log(`[ContaSimples] porta ${PORT} | Supabase: ${process.env.SUPABASE_URL ? 'ok' : 'NAO CONFIGURADO'}`)
})
