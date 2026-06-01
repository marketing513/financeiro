require('dotenv').config({ path: '/opt/financeiro-bot/.env' })
const http = require('http')
const nodemailer = require('nodemailer')

const GMAIL_USER = process.env.GMAIL_USER
const GMAIL_PASS = process.env.GMAIL_PASS
const EMAIL_DEST = process.env.EMAIL_DEST || GMAIL_USER
const PORT = 3001

if (!GMAIL_USER || !GMAIL_PASS) {
  console.error('[notificador] GMAIL_USER ou GMAIL_PASS não configurados')
  process.exit(1)
}

const transporter = nodemailer.createTransport({
  host: 'smtp.gmail.com',
  port: 465,
  secure: true,
  auth: { user: GMAIL_USER, pass: GMAIL_PASS },
})

function formatBRL(v) {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(v || 0)
}

async function enviarEmailGasto(gasto) {
  const attachments = []
  // Comprovante principal
  if (gasto.comprovante_url) {
    attachments.push({ filename: gasto.comprovante_nome || 'comprovante.pdf', path: gasto.comprovante_url })
  }
  // Comprovantes extras
  const extras = Array.isArray(gasto.comprovante_extras) ? gasto.comprovante_extras : []
  extras.forEach((ex, i) => {
    attachments.push({ filename: ex.nome || `comprovante_${i + 2}.pdf`, path: ex.url })
  })
  if (gasto.boleto_url) {
    attachments.push({ filename: gasto.boleto_nome || 'boleto.pdf', path: gasto.boleto_url })
  }
  if (gasto.nf_url) {
    attachments.push({ filename: gasto.nf_nome || 'nf.pdf', path: gasto.nf_url })
  }

  const statusLabel = gasto.status === 'pago' ? '✅ Pago' : gasto.status === 'cancelado' ? '❌ Cancelado' : '⏳ Pendente'
  const dataFmt = gasto.data ? new Date(gasto.data + 'T12:00:00').toLocaleDateString('pt-BR') : '—'

  const totalComprovantes = (gasto.comprovante_url ? 1 : 0) + extras.length
  const temBoleto = !!gasto.boleto_url
  const temNf = !!gasto.nf_url
  const partes = []
  if (totalComprovantes > 0) partes.push(totalComprovantes > 1 ? `Comprovante(${totalComprovantes})` : 'Comprovante')
  if (temBoleto) partes.push('Boleto')
  if (temNf) partes.push('NF')
  const anexosLabel = partes.length > 0 ? partes.join(' + ') : 'Sem anexos'

  function filePreviewHtml(url, nome, titulo) {
    if (!url) return ''
    const ext = (nome || '').split('.').pop()?.toLowerCase()
    const isImage = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'jfif'].includes(ext)
    if (isImage) {
      return `
        <div style="margin-top:12px">
          <p style="color:#6b7280;font-size:12px;margin:0 0 6px;font-weight:600">${titulo}</p>
          <a href="${url}" target="_blank">
            <img src="${url}" alt="${titulo}" style="max-width:100%;border-radius:6px;border:1px solid #e2e8f0;display:block" />
          </a>
          <p style="color:#9ca3af;font-size:11px;margin:4px 0 0">${nome}</p>
        </div>`
    }
    return `
      <div style="margin-top:12px">
        <p style="color:#6b7280;font-size:12px;margin:0 0 6px;font-weight:600">${titulo}</p>
        <a href="${url}" target="_blank" style="display:inline-flex;align-items:center;gap:8px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:10px 14px;text-decoration:none;color:#1e293b;font-size:13px">
          📄 ${nome || titulo}
        </a>
      </div>`
  }

  let anexosHtml = filePreviewHtml(gasto.comprovante_url, gasto.comprovante_nome, 'Comprovante')
  extras.forEach((ex, i) => {
    anexosHtml += filePreviewHtml(ex.url, ex.nome, `Comprovante ${i + 2}`)
  })
  anexosHtml += filePreviewHtml(gasto.boleto_url, gasto.boleto_nome, 'Boleto')
  anexosHtml += filePreviewHtml(gasto.nf_url, gasto.nf_nome, 'NF')

  // Preheader: texto invisível que aparece no preview do email
  const preheader = `${gasto.categoria_nome || ''} · ${formatBRL(gasto.valor)} · ${anexosLabel}`

  const html = `
  <div style="display:none;max-height:0;overflow:hidden;font-size:1px;color:#ffffff">${preheader}&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;</div>
  <div style="font-family:sans-serif;max-width:600px;margin:auto">
    <div style="background:#1e293b;color:white;padding:20px 24px;border-radius:8px 8px 0 0">
      <h2 style="margin:0;font-size:18px">💰 Novo Gasto Lançado</h2>
      <p style="margin:4px 0 0;font-size:13px;opacity:.8">Financeiro Bora Trocar</p>
    </div>
    <div style="background:#fff;border:1px solid #e2e8f0;border-top:none;padding:20px 24px;border-radius:0 0 8px 8px">
      <table style="width:100%;border-collapse:collapse">
        <tr style="border-bottom:1px solid #f1f5f9">
          <td style="padding:8px 0;color:#6b7280;font-size:13px;width:130px">Descrição</td>
          <td style="padding:8px 0;font-weight:600;font-size:15px">${gasto.descricao}</td>
        </tr>
        <tr style="border-bottom:1px solid #f1f5f9">
          <td style="padding:8px 0;color:#6b7280;font-size:13px">Valor</td>
          <td style="padding:8px 0;font-weight:700;font-size:20px;color:#1e293b">${formatBRL(gasto.valor)}</td>
        </tr>
        <tr style="border-bottom:1px solid #f1f5f9">
          <td style="padding:8px 0;color:#6b7280;font-size:13px">Categoria</td>
          <td style="padding:8px 0">${gasto.categoria_nome || '—'}</td>
        </tr>
        <tr style="border-bottom:1px solid #f1f5f9">
          <td style="padding:8px 0;color:#6b7280;font-size:13px">Status</td>
          <td style="padding:8px 0">${statusLabel}</td>
        </tr>
        <tr style="border-bottom:1px solid #f1f5f9">
          <td style="padding:8px 0;color:#6b7280;font-size:13px">Data</td>
          <td style="padding:8px 0">${dataFmt}</td>
        </tr>
        <tr style="border-bottom:1px solid #f1f5f9">
          <td style="padding:8px 0;color:#6b7280;font-size:13px">Mês</td>
          <td style="padding:8px 0">${gasto.mes_referencia || '—'}</td>
        </tr>
        ${gasto.forma_pagamento ? `<tr style="border-bottom:1px solid #f1f5f9"><td style="padding:8px 0;color:#6b7280;font-size:13px">Pagamento</td><td style="padding:8px 0;text-transform:capitalize">${gasto.forma_pagamento}</td></tr>` : ''}
        ${gasto.observacoes ? `<tr><td style="padding:8px 0;color:#6b7280;font-size:13px">Observações</td><td style="padding:8px 0">${gasto.observacoes}</td></tr>` : ''}
      </table>
      ${anexosHtml}
      <p style="color:#6b7280;font-size:13px;margin-top:16px;margin-bottom:0">
        ${gasto.categoria_nome || 'Sem categoria'} &nbsp;·&nbsp; ${anexosLabel}
      </p>
      <a href="http://72.60.158.88/financeiro/" style="display:inline-block;margin-top:16px;background:#1e293b;color:white;padding:10px 20px;border-radius:6px;text-decoration:none;font-size:14px">
        Abrir sistema →
      </a>
    </div>
  </div>`

  const colaboradorSegmento = gasto.colaborador ? ` | ${gasto.colaborador}` : ''
  const subject = `💰 ${gasto.descricao} — ${formatBRL(gasto.valor)} | ${gasto.categoria_nome || 'Sem categoria'}${colaboradorSegmento} | ${anexosLabel}`

  await transporter.sendMail({
    from: `"Financeiro Bora Trocar" <${GMAIL_USER}>`,
    to: EMAIL_DEST,
    subject,
    html,
    attachments,
  })

  console.log(`[${new Date().toISOString()}] Email enviado: ${gasto.descricao} ${formatBRL(gasto.valor)}`)
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')

  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }

  if (req.method === 'POST' && req.url === '/notificar') {
    let body = ''
    req.on('data', chunk => body += chunk)
    req.on('end', async () => {
      try {
        const gasto = JSON.parse(body)
        await enviarEmailGasto(gasto)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      } catch (err) {
        console.error('[notificador] Erro:', err.message)
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: err.message }))
      }
    })
    return
  }

  res.writeHead(404)
  res.end()
})

server.listen(PORT, () => {
  console.log(`[notificador] Servidor rodando na porta ${PORT}`)
})
