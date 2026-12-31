/**
 * Tasarım Arabam — Geciken sipariş alarmı
 *
 * Günde 3 kez (09:00, 13:00, 16:00) son kargolama günü bugün olan ya da süresi geçmiş, hâlâ kargoya
 * verilmemiş sipariş kaldıysa seçili kişilere (varsayılan: Çağla ve Sibel) tek bildirim gönderir.
 * Kural uygulamadaki src/services/gecikmeService.ts + toplamaService.ts ile aynıdır.
 * Depo herkese açık: kayda yalnızca sayılar yazılır.
 */
const { ACIK_TRENDYOL, IKAS_ACIK } = require('./siparis-cek')

const SAATLER = [9, 13, 16]
const IKAS_KAPALI = ['CANCELLED', 'REFUNDED', 'DRAFT', 'WAITING_UPSELL_ACTION', 'REFUND_REQUESTED']
const IKAS_ESKI_GUN = 14
const GUN = 24 * 3600e3
const TR = 3 * 3600e3 // Türkiye yıl boyu UTC+3
const LINK = 'https://tasarim-arabam-panel.web.app/gorevler/?sayfa=geciken'

const gunSonu = (ms) => Math.floor((ms + TR) / GUN) * GUN + GUN - 60e3 - TR
const msYap = (x) => (typeof x === 'number' ? x : Date.parse(x) || 0)

/** Bugün çıkması gereken ya da gecikmiş siparişler */
function acilSiparisler(trendyol, ikas, siteGun, simdi) {
  const bugunSonu = gunSonu(simdi)
  const acil = []
  for (const s of trendyol) {
    if (!s || !ACIK_TRENDYOL.includes(s.statu) || !s.sonKargolama || s.sonKargolama > bugunSonu + 60e3) continue
    if (!(s.satirlar || []).some((l) => !l.iptal && l.adet > 0)) continue
    acil.push(s.sonKargolama)
  }
  for (const s of ikas) {
    if (!s || !s.paketDurumu || !IKAS_ACIK.includes(s.paketDurumu) || IKAS_KAPALI.includes(s.status)) continue
    if (!(s.satirlar || []).some((l) => l.adet > 0 && (!l.durum || l.durum === 'UNFULFILLED'))) continue
    const t = msYap(s.orderedAt)
    if (t < simdi - IKAS_ESKI_GUN * GUN) continue
    const son = gunSonu(t + siteGun * GUN)
    if (son <= bugunSonu) acil.push(son)
  }
  const gecmis = acil.filter((t) => t < simdi).length
  return { gecmis, bugun: acil.length - gecmis }
}

const cumle = (g, b) => (g && b ? `${g} siparişin süresi geçti, ${b} sipariş bugün kargoya çıkmalı.` : g ? `${g} siparişin kargolama süresi geçti.` : `${b} sipariş bugün kargoya çıkmalı.`)

function alicilariBul(ayar, kullanicilar) {
  const aktif = kullanicilar.filter((k) => k && k.aktif !== false)
  if (ayar && Array.isArray(ayar.alicilar)) return aktif.filter((k) => ayar.alicilar.includes(k.id))
  return aktif.filter((k) => String(k.adSoyad || '').toLocaleLowerCase('tr-TR').split(/\s+/).some((a) => a === 'çağla' || a === 'sibel'))
}

/** @param t { gun, saat, dakika } Türkiye saati */
async function gecikmeAlarmi({ db, KOK, t, b, listeOku, tokenlariOku, kullanicilariOku, gonder, gecersizleriSil, simdi = Date.now() }) {
  if (t.saat < SAATLER[0] || t.saat >= 18) return { atlandi: 'saat' }
  const dilim = SAATLER.filter((s) => s <= t.saat).pop()
  const ref = db.doc(`${KOK}/meta/gecikme-alarm`)
  const d = (await ref.get()).data() || {}
  if (d.gun === t.gun && Number(d.dilim) >= dilim) return { atlandi: 'gönderildi' }
  const ayar = await b.degerOku('gecikme-ayar', null)
  if (ayar && ayar.acik === false) return { atlandi: 'kapalı' }
  const [ty, ik] = await Promise.all([listeOku('trendyol-siparisler'), listeOku('ikas-siparisler')])
  const s = acilSiparisler(ty, ik, Number(ayar?.siteGun) || 2, simdi)
  let gonderilen = 0
  const alicilar = alicilariBul(ayar, await kullanicilariOku())
  if (s.gecmis + s.bugun > 0) {
    const kisiye = await tokenlariOku()
    const gecersizler = new Set()
    for (const k of alicilar) {
      gonderilen += await gonder(kisiye.get(k.id), { baslik: '🔴 Kargoya çıkması gereken siparişler', govde: cumle(s.gecmis, s.bugun), tag: 'geciken-siparis', link: LINK }, gecersizler)
    }
    await gecersizleriSil(gecersizler)
  }
  await ref.set({ gun: t.gun, dilim, zaman: simdi, ...s, gonderilen, aliciSayisi: alicilar.length })
  return { ...s, gonderilen, alici: alicilar.length }
}

module.exports = { gecikmeAlarmi, _test: { acilSiparisler, alicilariBul, gunSonu } }
