require('dotenv').config({ path: '/opt/financeiro-bot/.env' })
const https = require('https')
const nodemailer = require('nodemailer')
const { createClient } = require('@supabase/supabase-js')

const SUPABASE_URL     = process.env.SUPABASE_URL
const SUPABASE_KEY     = process.env.SUPABASE_KEY
const TELEGRAM_TOKEN   = process.env.TELEGRAM_TOKEN
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID
const GMAIL_USER       = process.env.GMAIL_USER
const GMAIL_PASS       = process.env.GMAIL_PASS
const EMAIL_DEST       = process.env.EMAIL_DEST || GMAIL_USER

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('Variaveis de ambiente faltando: SUPABASE_URL, SUPABASE_KEY')
  process.exit(1)
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY)

// --- Telegram ---
function sendTelegram(msg) {
  if (!TELEGRAM_TOKEN || !TELEGRAM_CHAT_ID) {
    console.log('[Telegram] Token não configurado, pulando.')
    return Promise.resolve()
  }
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: msg, parse_mode: 'HTML' })
    const req = https.request({
      hostname: 'api.telegram.org',
      path: `/bot${TELEGRAM_TOKEN}/sendMessage`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      let data = ''
      res.on('data', d => data += d)
      res.on('end', () => {
        const parsed = JSON.parse(data)
        if (!parsed.ok) console.error('Telegram error:', parsed)
        resolve(parsed)
      })
    })
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

// --- Email ---
let transporter = null
if (GMAIL_USER && GMAIL_PASS) {
  transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: { user: GMAIL_USER, pass: GMAIL_PASS },
  })
}

async function sendEmail(subject, html) {
  if (!transporter) {
    console.log('[Email] Gmail não configurado, pulando.')
    return
  }
  try {
    await transporter.sendMail({
      from: `"Financeiro Bora Trocar" <${GMAIL_USER}>`,
      to: EMAIL_DEST,
      subject,
      html,
    })
    console.log(`[${new Date().toISOString()}] Email enviado: ${subject}`)
  } catch (err) {
    console.error('[Email] Erro:', err.message)
  }
}

// --- Utils ---
function formatBRL(v) {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(v || 0)
}

function mesAtual() {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}

// --- Notificação de Pendentes ---
async function notificarPendentes() {
  const mes = mesAtual()
  const hoje = new Date()
  const depoisAmanha = new Date(hoje)
  depoisAmanha.setDate(depoisAmanha.getDate() + 2)
  const fmtDate = d => d.toISOString().split('T')[0]

  const { data, error } = await supabase
    .from('gastos')
    .select('*, categoria:categorias_gasto(nome)')
    .eq('mes_referencia', mes)
    .eq('status', 'pendente')
    .not('data', 'is', null)
    .lte('data', fmtDate(depoisAmanha))
    .order('data')

  if (error) { console.error('Erro Supabase:', error.message); return }
  if (!data || data.length === 0) {
    console.log(`[${new Date().toISOString()}] Nenhum pendente urgente. OK.`)
    return
  }

  const vencidos     = data.filter(g => g.data <= fmtDate(hoje))
  const proximamente = data.filter(g => g.data > fmtDate(hoje))

  // Telegram (texto simples)
  let msg = `\u{1F514} <b>Financeiro Bora Trocar</b>\n\u{1F4C5} ${new Date().toLocaleDateString('pt-BR')}\n\n`
  if (vencidos.length > 0) {
    msg += `\u26A0\uFE0F <b>Vencidos / Vence hoje:</b>\n`
    for (const g of vencidos) {
      msg += `  \u2022 ${g.descricao} \u2014 <b>${formatBRL(g.valor)}</b>`
      if (g.categoria?.nome) msg += ` [${g.categoria.nome.split(' ')[0]}]`
      msg += '\n'
    }
    msg += '\n'
  }
  if (proximamente.length > 0) {
    msg += `\u{1F4CB} <b>Vence nos proximos 2 dias:</b>\n`
    for (const g of proximamente) {
      const d = new Date(g.data + 'T12:00:00')
      msg += `  \u2022 ${g.descricao} \u2014 <b>${formatBRL(g.valor)}</b> (${d.toLocaleDateString('pt-BR')})`
      if (g.categoria?.nome) msg += ` [${g.categoria.nome.split(' ')[0]}]`
      msg += '\n'
    }
  }

  const { data: todos } = await supabase
    .from('gastos').select('valor, status')
    .eq('mes_referencia', mes).neq('status', 'cancelado')

  let totalPend = 0, totalGeral = 0
  if (todos) {
    totalPend  = todos.filter(g => g.status === 'pendente').reduce((s, g) => s + (g.valor || 0), 0)
    totalGeral = todos.reduce((s, g) => s + (g.valor || 0), 0)
    msg += `\n\u{1F4B0} Total pendente: <b>${formatBRL(totalPend)}</b> / ${formatBRL(totalGeral)}`
  }
  msg += `\n\n\u{1F517} <a href="http://72.60.158.88/financeiro/">Abrir sistema</a>`

  // Email HTML
  const buildRows = (arr) => arr.map(g => `
    <tr>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0">${g.descricao}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;color:#dc2626;font-weight:600">${formatBRL(g.valor)}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;color:#6b7280;font-size:12px">${g.categoria?.nome?.split(' ')[0] || ''}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;font-size:12px">${g.data ? new Date(g.data + 'T12:00:00').toLocaleDateString('pt-BR') : ''}</td>
    </tr>`).join('')

  const emailHtml = `
  <div style="font-family:sans-serif;max-width:600px;margin:auto">
    <div style="background:#1e293b;color:white;padding:20px 24px;border-radius:8px 8px 0 0">
      <h2 style="margin:0;font-size:18px">🔔 Financeiro Bora Trocar</h2>
      <p style="margin:4px 0 0;font-size:13px;opacity:.8">${new Date().toLocaleDateString('pt-BR', { weekday:'long', day:'numeric', month:'long' })}</p>
    </div>
    <div style="background:#fff;border:1px solid #e2e8f0;border-top:none;padding:20px 24px;border-radius:0 0 8px 8px">
      ${vencidos.length > 0 ? `
        <h3 style="color:#dc2626;margin-top:0">⚠️ Vencidos / Vencem hoje (${vencidos.length})</h3>
        <table style="width:100%;border-collapse:collapse;margin-bottom:16px">
          <thead><tr style="background:#fef2f2">
            <th style="padding:6px 8px;text-align:left;font-size:12px;color:#6b7280">Descrição</th>
            <th style="padding:6px 8px;text-align:left;font-size:12px;color:#6b7280">Valor</th>
            <th style="padding:6px 8px;text-align:left;font-size:12px;color:#6b7280">Categoria</th>
            <th style="padding:6px 8px;text-align:left;font-size:12px;color:#6b7280">Data</th>
          </tr></thead>
          <tbody>${buildRows(vencidos)}</tbody>
        </table>` : ''}
      ${proximamente.length > 0 ? `
        <h3 style="color:#d97706;margin-top:0">📋 Vencem nos próximos 2 dias (${proximamente.length})</h3>
        <table style="width:100%;border-collapse:collapse;margin-bottom:16px">
          <thead><tr style="background:#fffbeb">
            <th style="padding:6px 8px;text-align:left;font-size:12px;color:#6b7280">Descrição</th>
            <th style="padding:6px 8px;text-align:left;font-size:12px;color:#6b7280">Valor</th>
            <th style="padding:6px 8px;text-align:left;font-size:12px;color:#6b7280">Categoria</th>
            <th style="padding:6px 8px;text-align:left;font-size:12px;color:#6b7280">Data</th>
          </tr></thead>
          <tbody>${buildRows(proximamente)}</tbody>
        </table>` : ''}
      <div style="background:#f8fafc;border-radius:6px;padding:12px 16px;margin-top:8px">
        <span style="color:#6b7280;font-size:13px">Total pendente:</span>
        <strong style="color:#dc2626;font-size:16px;margin-left:8px">${formatBRL(totalPend)}</strong>
        <span style="color:#9ca3af;font-size:13px"> / ${formatBRL(totalGeral)} total</span>
      </div>
      <a href="http://72.60.158.88/financeiro/" style="display:inline-block;margin-top:16px;background:#1e293b;color:white;padding:10px 20px;border-radius:6px;text-decoration:none;font-size:14px">
        Abrir sistema →
      </a>
    </div>
  </div>`

  const temVencidos = vencidos.length > 0
  const subject = temVencidos
    ? `⚠️ ${vencidos.length} conta(s) vencida(s) — Financeiro BT`
    : `📋 ${proximamente.length} conta(s) vencem em breve — Financeiro BT`

  await Promise.all([sendTelegram(msg), sendEmail(subject, emailHtml)])
  console.log(`[${new Date().toISOString()}] Notificacao pendentes enviada (${data.length} gastos)`)
}

// --- Resumo Semanal ---
async function notificarResumoSemanal() {
  const mes = mesAtual()

  const { data, error } = await supabase
    .from('gastos')
    .select('valor, status, categoria:categorias_gasto(nome)')
    .eq('mes_referencia', mes)
    .neq('status', 'cancelado')

  if (error || !data) return

  const total = data.reduce((s, g) => s + (g.valor || 0), 0)
  const pago  = data.filter(g => g.status === 'pago').reduce((s, g) => s + (g.valor || 0), 0)
  const pend  = data.filter(g => g.status === 'pendente').reduce((s, g) => s + (g.valor || 0), 0)

  const porCat = {}
  data.forEach(g => {
    const nome = g.categoria?.nome?.split(' ')[0] || 'Outros'
    if (!porCat[nome]) porCat[nome] = 0
    porCat[nome] += g.valor || 0
  })

  const nomeMes = new Date().toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' })
  const emojiMap = { Custos: '🏢', Software: '💻', Marketing: '📣', Colaboradores: '👥', Insumos: '📦' }

  // Telegram
  let msg = `\u{1F4CA} <b>Resumo Semanal \u2014 ${nomeMes}</b>\n\n`
  msg += `\u2705 Pago: <b>${formatBRL(pago)}</b>\n`
  msg += `\u23F3 Pendente: <b>${formatBRL(pend)}</b>\n`
  msg += `\u{1F4B0} Total: <b>${formatBRL(total)}</b>\n`
  msg += `\n<b>Por categoria:</b>\n`
  for (const [cat, val] of Object.entries(porCat).sort((a, b) => b[1] - a[1])) {
    const emoji = Object.entries(emojiMap).find(([k]) => cat.startsWith(k))?.[1] || '📌'
    msg += `  ${emoji} ${cat}: ${formatBRL(val)}\n`
  }

  const { data: semComp } = await supabase
    .from('gastos').select('id')
    .eq('mes_referencia', mes).neq('status', 'cancelado').is('comprovante_url', null)

  if (semComp && semComp.length > 0) msg += `\n⚠️ ${semComp.length} gasto(s) sem comprovante`
  msg += `\n\n🔗 <a href="http://72.60.158.88/financeiro/">Abrir sistema</a>`

  // Email HTML
  const catRows = Object.entries(porCat).sort((a, b) => b[1] - a[1]).map(([cat, val]) => {
    const emoji = Object.entries(emojiMap).find(([k]) => cat.startsWith(k))?.[1] || '📌'
    const pct = total > 0 ? ((val / total) * 100).toFixed(0) : 0
    return `<tr>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0">${emoji} ${cat}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;font-weight:600">${formatBRL(val)}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #f0f0f0;color:#6b7280;font-size:12px">${pct}%</td>
    </tr>`
  }).join('')

  const emailHtml = `
  <div style="font-family:sans-serif;max-width:600px;margin:auto">
    <div style="background:#1e293b;color:white;padding:20px 24px;border-radius:8px 8px 0 0">
      <h2 style="margin:0;font-size:18px">📊 Resumo Semanal — ${nomeMes}</h2>
      <p style="margin:4px 0 0;font-size:13px;opacity:.8">Financeiro Bora Trocar</p>
    </div>
    <div style="background:#fff;border:1px solid #e2e8f0;border-top:none;padding:20px 24px;border-radius:0 0 8px 8px">
      <div style="display:flex;gap:12px;margin-bottom:20px">
        <div style="flex:1;background:#f0fdf4;border-radius:8px;padding:12px 16px">
          <div style="font-size:12px;color:#6b7280">✅ Pago</div>
          <div style="font-size:20px;font-weight:700;color:#16a34a">${formatBRL(pago)}</div>
        </div>
        <div style="flex:1;background:#fefce8;border-radius:8px;padding:12px 16px">
          <div style="font-size:12px;color:#6b7280">⏳ Pendente</div>
          <div style="font-size:20px;font-weight:700;color:#d97706">${formatBRL(pend)}</div>
        </div>
        <div style="flex:1;background:#f8fafc;border-radius:8px;padding:12px 16px">
          <div style="font-size:12px;color:#6b7280">💰 Total</div>
          <div style="font-size:20px;font-weight:700">${formatBRL(total)}</div>
        </div>
      </div>
      <h3 style="margin:0 0 8px;font-size:14px;color:#374151">Por categoria</h3>
      <table style="width:100%;border-collapse:collapse">
        <thead><tr style="background:#f8fafc">
          <th style="padding:6px 8px;text-align:left;font-size:12px;color:#6b7280">Categoria</th>
          <th style="padding:6px 8px;text-align:left;font-size:12px;color:#6b7280">Total</th>
          <th style="padding:6px 8px;text-align:left;font-size:12px;color:#6b7280">%</th>
        </tr></thead>
        <tbody>${catRows}</tbody>
      </table>
      ${semComp && semComp.length > 0 ? `<p style="color:#d97706;font-size:13px;margin-top:12px">⚠️ ${semComp.length} gasto(s) sem comprovante anexado</p>` : ''}
      <a href="http://72.60.158.88/financeiro/" style="display:inline-block;margin-top:16px;background:#1e293b;color:white;padding:10px 20px;border-radius:6px;text-decoration:none;font-size:14px">
        Abrir sistema →
      </a>
    </div>
  </div>`

  await Promise.all([sendTelegram(msg), sendEmail(`📊 Resumo Semanal ${nomeMes} — Financeiro BT`, emailHtml)])
  console.log(`[${new Date().toISOString()}] Resumo semanal enviado`)
}

const modo = process.argv[2] || 'pendentes'
if (modo === 'pendentes') notificarPendentes().catch(console.error)
else if (modo === 'resumo') notificarResumoSemanal().catch(console.error)
else console.log('Uso: node bot.js [pendentes|resumo]')
