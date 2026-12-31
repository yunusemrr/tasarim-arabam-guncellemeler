/**
 * Reklamın gerçek kârı için: sitenin (ikas) son 30 günlük siparişlerinde ürün maliyetinin ciroya oranı.
 * Yalnızca BÜTÜN ürünlerinin maliyeti bilinen siparişler orana girer. Eşleştirme ve maliyet kuralı
 * uygulamadaki src/services/stokService.ts (eslestir, birimMaliyet) ile aynıdır.
 */
const { ikasCek } = require('./siparis-cek')
const GUN = 24 * 3600e3
const kucuk = (s) => String(s || '').trim().toLocaleLowerCase('tr-TR')
const ekAd = (ad, v) => kucuk(`${ad}|${v}`)

function eslestir(adaylar, barkod, sku, ad, varyant) {
  const b = kucuk(barkod), k = kucuk(sku), a = kucuk(ad), v = kucuk(varyant)
  return (b && adaylar.find((u) => kucuk(u.barkod) === b)) || (k && adaylar.find((u) => kucuk(u.stokKodu) === k)) ||
    (a && adaylar.find((u) => kucuk(u.ad) === a && kucuk(u.varyant) === v)) ||
    adaylar.find((u) => (u.ekKodlar || []).some((x) => { const e = kucuk(x); return e && (e === b || e === k || e === ekAd(ad, varyant)) })) || null
}
function birimMaliyet(u, urunler) {
  if (u.maliyet) return Number(u.maliyet)
  return (u.recete || []).reduce((t, r) => { const h = urunler.find((x) => x.id === r.hammaddeId); return t + (h ? (Number(h.maliyet) || 0) * r.miktar : 0) }, 0)
}

function ozetle(siparisler, urunler, simdi, gun = 30) {
  const adaylar = urunler.filter((u) => u && u.aktif && u.tur !== 'hammadde')
  const o = { gun, siparis: 0, ciro: 0, maliyetliSiparis: 0, maliyetliCiro: 0, maliyet: 0 }
  const eksik = new Map()
  for (const s of siparisler) {
    const t = typeof s.orderedAt === 'number' ? s.orderedAt : Date.parse(s.orderedAt) || 0
    if (t < simdi - gun * GUN || /cancel|refund|draft/i.test(String(s.status))) continue
    const ciro = Number(s.totalFinalPrice) || 0
    const satirlar = (s.orderLineItems || []).filter((l) => Number(l.quantity) > 0 && !/cancel|refund/i.test(String(l.status)))
    if (!ciro || !satirlar.length) continue
    o.siparis += 1; o.ciro += ciro
    let maliyet = 0, tam = true
    for (const l of satirlar) {
      const v = l.variant || {}
      const varyant = (v.variantValues || []).map((x) => x.variantValueName).filter(Boolean).join(' / ')
      const u = eslestir(adaylar, (v.barcodeList || [])[0], v.sku, v.name, varyant)
      const birim = u ? birimMaliyet(u, urunler) : 0
      if (!birim) { tam = false; eksik.set(v.name || '?', (eksik.get(v.name || '?') || 0) + Number(l.quantity)) }
      maliyet += birim * Number(l.quantity)
    }
    if (tam) { o.maliyetliSiparis += 1; o.maliyetliCiro += ciro; o.maliyet += maliyet }
  }
  for (const k of ['ciro', 'maliyetliCiro', 'maliyet']) o[k] = Math.round(o[k] * 100) / 100
  o.eksikler = [...eksik].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([ad]) => ad)
  return o
}

async function siteMaliyetOzeti({ b, http, listeOku, simdi = Date.now() }) {
  const ayar = await b.degerOku('ikas-ayar', {})
  if (!ayar?.clientId || !ayar?.clientSecret) return null
  const [siparisler, urunler] = await Promise.all([ikasCek(ayar, http, 10, (o) => o), listeOku('stok-urunler')])
  return ozetle(siparisler, urunler, simdi)
}
module.exports = { siteMaliyetOzeti, _test: { ozetle } }
