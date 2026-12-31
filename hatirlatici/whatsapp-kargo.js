/**
 * Tasarım Arabam — WhatsApp kargo mesajı (yalnızca site / ikas siparişleri)
 *
 * Uygulamada Ayarlar › WhatsApp'tan AÇILMADIKÇA hiçbir mesaj gitmez. Ayrıca GitHub'da WHATSAPP_TOKEN gerekir.
 * Sipariş kargoya verilip takip numarası oluşunca, Meta'da onaylı şablonla müşteriye bir kez takip linki gönderir.
 * Açılmadan önce çıkmış kargolara mesaj gitmez. Şablon, mesajın otomatik olduğunu söyler.
 * Telefon numarası hiçbir yere kaydedilmez; depo herkese açık olduğu için kayda yalnızca sayı yazılır.
 */
const { ikasToken } = require('./siparis-cek')

const GRAPH_SURUM = 'v23.0'
const GUN = 24 * 3600e3
const KARGODA = ['FULFILLED', 'PARTIALLY_FULFILLED']
const IPTAL = ['CANCELLED', 'REFUNDED', 'DRAFT', 'REFUND_REQUESTED']
const SORGU = `query listOrder($pagination: PaginationInput, $sort: String) {
    listOrder(pagination: $pagination, sort: $sort) {
      data {
        id orderNumber orderedAt status orderPackageStatus
        customer { firstName fullName phone }
        shippingAddress { firstName phone }
        orderPackages { id trackingInfo { cargoCompany trackingLink trackingNumber } }
      }
    }
  }`

/** Türkiye cep numarasını 905XXXXXXXXX yapar; + ile yazılmış yabancı numarayı olduğu gibi alır */
function telefonDuzelt(ham) {
  const s = String(ham || '').trim()
  let d = s.replace(/\D/g, '')
  if (d.startsWith('00')) d = d.slice(2)
  if (/^5\d{9}$/.test(d)) d = '90' + d
  else if (/^05\d{9}$/.test(d)) d = '9' + d
  if (/^905\d{9}$/.test(d)) return d
  return (s.startsWith('+') || s.startsWith('00')) && !d.startsWith('90') && d.length >= 9 && d.length <= 15 ? d : ''
}

/** Kargoya verilmiş ve takip bilgisi olan siparişin paketi */
function kargoBilgisi(o) {
  if (!KARGODA.includes(o.orderPackageStatus) || IPTAL.includes(o.status)) return null
  const p = (o.orderPackages || []).map((x) => x?.trackingInfo).find((x) => x && x.trackingNumber && /^https?:\/\//.test(x.trackingLink || ''))
  return p ? { firma: p.cargoCompany || 'kargo', link: p.trackingLink } : null
}

// Şablon değişkenlerinde satır sonu, sekme ve art arda boşluk olamaz
const temiz = (x, n = 60) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, n)

async function whatsappKargo({ db, KOK, b, http, t, token = process.env.WHATSAPP_TOKEN, simdi = Date.now() }) {
  const ayar = await b.degerOku('whatsapp-ayar', null)
  if (!ayar || ayar.acik !== true) return { atlandi: 'kapalı' }
  token = String(token || '').trim()
  if (!token || !/^\d{8,20}$/.test(String(ayar.telefonId || '')) || !ayar.sablon) return { atlandi: 'anahtar ya da ayar eksik' }
  if (t.saat < 9 || t.saat >= 21) return { atlandi: 'saat' }
  const ikas = await b.degerOku('ikas-ayar', {})
  if (!ikas?.clientId || !ikas?.clientSecret) return { atlandi: 'ikas yok' }

  const ikasAnahtar = await ikasToken(ikas, http)
  const r = await http({
    host: 'api.myikas.com', path: '/api/v2/admin/graphql', method: 'POST', headers: { Authorization: `Bearer ${ikasAnahtar}` },
    body: { query: SORGU, variables: { pagination: { limit: 100, page: 1 }, sort: '-orderedAt' } }
  })
  if (!r.ok || r.data?.errors?.length) throw new Error('ikas kargo sorgusu reddedildi')
  const siparisler = r.data?.data?.listOrder?.data || []
  const kargoda = siparisler.map((o) => ({ o, k: kargoBilgisi(o) })).filter((x) => x.k)

  const ref = db.doc(`${KOK}/meta/whatsapp-durum`)
  const d = (await ref.get()).data() || {}
  const gorulen = d.gorulen || {}
  // Yeni açıldı (ya da kapatılıp yeniden açıldı): şimdiye kadar çıkmış olanları "görüldü" say, mesaj atma
  if (Number(d.acilis || -1) !== Number(ayar.acilis || 0)) {
    kargoda.forEach(({ o }) => { gorulen[o.id] = { z: simdi, n: 9 } })
    await ref.set({ acilis: Number(ayar.acilis || 0), gorulen })
    return { baslangic: kargoda.length }
  }

  const ozet = { gitti: 0, hata: 0 }
  const kayitlar = []
  for (const { o, k } of kargoda) {
    const onceki = gorulen[o.id]
    if (onceki && onceki.n >= 3) continue
    if (ozet.gitti + ozet.hata >= 20) break
    // Önce işaretle, sonra gönder: iş yarıda kesilirse müşteriye iki kez gitmesin
    gorulen[o.id] = { z: simdi, n: 9 }
    await ref.set({ acilis: d.acilis, gorulen })
    const tel = telefonDuzelt(o.shippingAddress?.phone) || telefonDuzelt(o.customer?.phone)
    const ad = temiz(o.shippingAddress?.firstName || o.customer?.firstName || o.customer?.fullName, 40) || 'Değerli müşterimiz'
    let c
    if (!tel) c = { ok: false, status: 400, error: 'Telefon numarası yok ya da hatalı' }
    else {
      c = await http({
        host: 'graph.facebook.com', path: `/${GRAPH_SURUM}/${ayar.telefonId}/messages`, method: 'POST', headers: { Authorization: `Bearer ${token}` },
        body: {
          messaging_product: 'whatsapp', to: tel, type: 'template',
          template: { name: ayar.sablon, language: { code: 'tr' }, components: [{ type: 'body', parameters: [ad, temiz(o.orderNumber), temiz(k.firma), temiz(k.link, 500)].map((text) => ({ type: 'text', text })) }] }
        }
      })
      // Kesin reddedildiyse (mesaj gitmedi) toplam 3 kez denenir; cevap gelmediyse gitmiş olabilir, tekrar denenmez
      if (!c.ok && c.status >= 400) gorulen[o.id] = { z: simdi, n: Number(onceki?.n || 0) + 1 }
    }
    c.ok ? (ozet.gitti += 1) : (ozet.hata += 1)
    kayitlar.push({
      id: `${o.id}`, no: String(o.orderNumber || ''), musteri: ad, zaman: simdi, durum: c.ok ? 'gitti' : 'hata',
      ...(c.ok ? {} : { hata: !tel ? c.error : c.status === 401 ? 'WhatsApp anahtarı geçersiz' : c.status ? `WhatsApp kabul etmedi (${c.error})` : 'Cevap alınamadı' })
    })
    if (c.status === 401) break // anahtar bozuk: diğerlerini de denemenin anlamı yok
  }
  if (kayitlar.length) {
    Object.keys(gorulen).forEach((id) => { if (gorulen[id].z < simdi - 90 * GUN) delete gorulen[id] })
    await ref.set({ acilis: d.acilis, gorulen })
    const yeniId = new Set(kayitlar.map((x) => x.id))
    await b.guncelle('whatsapp-gonderimler', [], (l) => [...kayitlar.reverse(), ...(Array.isArray(l) ? l : []).filter((x) => !yeniId.has(x.id))].slice(0, 200))
  }
  return ozet
}

module.exports = { whatsappKargo, _test: { telefonDuzelt, kargoBilgisi } }
