/**
 * Tasarım Arabam — Görev hatırlatıcı (GitHub Actions ile ücretsiz çalışır)
 *
 * Her 5 dakikada bir GitHub tarafından çalıştırılır:
 *   - Zamanı gelmiş ve tamamlanmamış görevleri, görevin verildiği kişinin telefonlarına bildirir;
 *     "tamamlandı" denene kadar görevdeki aralıkta (varsayılan 60 dk) tekrar eder.
 *   - Personel bir görevi tamamlayınca görevi veren kişiye bir kez haber verir.
 *   - Sessiz saatler: Türkiye saatiyle 18:00 – 06:30 arası hiçbir görev bildirimi göndermez.
 *   - Türkiye saatiyle 09:00'dan sonraki ilk çalışmada günlük görev özetini gönderir (günde bir kez).
 *   - 09:00, 13:00 ve 16:00'da geciken sipariş alarmı (bkz. gecikme-alarm.js).
 *   - Trendyol müşteri sorularını çeker, cevap taslağı hazırlar, uygulamada onaylananları gönderir (bkz. musteri-sorulari.js).
 *   - Uygulamada açıldıysa kargoya çıkan site siparişleri için WhatsApp mesajı gönderir (bkz. whatsapp-kargo.js).
 *   - Türkiye saatiyle 09:30'dan sonra dünün Meta reklam raporunu hazırlar (günde bir kez; bkz. meta-rapor.js).
 *
 * Gerekli GitHub secret: FIREBASE_SERVICE_ACCOUNT (Firebase › Proje ayarları › Hizmet hesapları › Yeni özel anahtar oluştur, JSON'un tamamı)
 * Meta raporu için: META_TOKEN
 * WhatsApp kargo mesajı için: WHATSAPP_TOKEN
 * Siparişleri sunucuda yenilemek için: hatirlatici/siparis-ayar.json içindeki "mod" (kapali / deneme / acik) — bkz. siparis-cek.js
 */
const admin = require('firebase-admin')

const hesap = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '{}')
if (!hesap.project_id) { console.error('FIREBASE_SERVICE_ACCOUNT secret eksik'); process.exit(1) }
admin.initializeApp({ credential: admin.credential.cert(hesap) })
const db = admin.firestore()
const logger = { info: console.log }
const KOK = 'isletmeler/tasarim-arabam'
const { bulut, istekAt } = require('./siparis-cek')
const b = bulut(db, KOK, admin.firestore.FieldValue)
const ADRES = 'https://tasarim-arabam-panel.web.app/gorevler/'

/** Uygulamanın buluttaki bir veri listesini okur (büyük veriler parçalara bölünmüş olabilir) */
async function listeOku(anahtar) {
  const ana = await db.doc(`${KOK}/veri/${anahtar}`).get()
  const v = ana.data()
  if (!v || v.silindi) return []
  let json = v.json
  if (typeof json !== 'string') {
    json = ''
    for (let i = 0; i < Number(v.parca || 0); i++) {
      const p = (await db.doc(`${KOK}/parcalar/${anahtar}__${i}`).get()).data()
      if (!p || p.surum !== v.surum) throw new Error('parça uyuşmadı')
      json += p.json
    }
  }
  try { const l = JSON.parse(json); return Array.isArray(l) ? l : [] } catch { return [] }
}
const gorevleriOku = () => listeOku('gorevler')
const kullanicilariOku = () => listeOku('kullanicilar')

async function tokenlariOku() {
  const t = (await db.doc(`${KOK}/meta/bildirim`).get()).data()?.tokenlar || {}
  const kisiye = new Map()
  Object.entries(t).forEach(([anahtar, x]) => {
    if (!x || x.silindi || !x.token || !x.kullaniciId) return
    if (!kisiye.has(x.kullaniciId)) kisiye.set(x.kullaniciId, [])
    kisiye.get(x.kullaniciId).push({ anahtar, token: x.token })
  })
  return kisiye
}

const saatYaz = (ms) => new Date(ms).toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

/** Bir kişinin tüm telefonlarına gönderir; geçersiz adresleri temizler */
async function gonder(tokenlar, veri, gecersizler) {
  if (!tokenlar?.length) return 0
  const r = await admin.messaging().sendEachForMulticast({
    tokens: tokenlar.map((t) => t.token),
    data: Object.fromEntries(Object.entries(veri).map(([k, v]) => [k, String(v ?? '')])),
    webpush: { headers: { Urgency: 'high', TTL: '3600' } }
  })
  r.responses.forEach((x, i) => {
    const kod = x.error?.code || ''
    if (kod.includes('registration-token-not-registered') || kod.includes('invalid-registration-token') || kod.includes('invalid-argument')) gecersizler.add(tokenlar[i].anahtar)
  })
  return r.successCount
}

async function gecersizleriSil(gecersizler) {
  if (!gecersizler.size) return
  const guncelleme = {}
  gecersizler.forEach((a) => { guncelleme[`tokenlar.${a}`] = admin.firestore.FieldValue.delete() })
  await db.doc(`${KOK}/meta/bildirim`).update(guncelleme).catch(() => undefined)
}


async function hatirlat() {
  const simdi = Date.now()
  const [gorevler, kisiye] = await Promise.all([gorevleriOku(), tokenlariOku()])
  const durumRef = db.doc(`${KOK}/meta/hatirlatma`)
  const durum = (await durumRef.get()).data() || {}
  const son = durum.son || {}
  const tamamBildirildi = durum.tamamBildirildi || {}
  const baslamaBildirildi = durum.baslamaBildirildi || {}
  const gecersizler = new Set()
  let gonderilen = 0
  // Sessiz saatler: 18:00 – 06:30 (Türkiye) arası hiç bildirim gitmez
  const tr = istanbul()
  const sessiz = tr.saat * 60 + tr.dakika >= 18 * 60 || tr.saat * 60 + tr.dakika < 6 * 60 + 30

  // Bildirimler üst üste gelmesin: her çalışmada (5 dk) kişi başına EN FAZLA BİR hatırlatma.
  // Sıra: önce en önemli, sonra en uzun süredir hatırlatılmayan, sonra en eski.
  const ONEM = { acil: 4, onemli: 3, normal: 2, dusuk: 1 }
  const EMOJI = { acil: '🔴', onemli: '🟠', normal: '🔵', dusuk: '🟢' }
  const kisiSirasi = new Map()
  for (const g of gorevler) {
    if (!g || !g.id || (g.durum !== 'bekliyor' && g.durum !== 'islemde') || Number(g.zaman) > simdi) continue
    // İşleme alınmış (1. tik) görevler 3 kat seyrek hatırlatılır
    const aralik = Math.max(15, Number(g.tekrarDk) || 60) * 60 * 1000 * (g.durum === 'islemde' ? 3 : 1)
    const sonGonderim = Number(son[g.id] || 0)
    if (sonGonderim >= g.zaman && simdi - sonGonderim < aralik - 60 * 1000) continue
    if (!kisiSirasi.has(g.atananId)) kisiSirasi.set(g.atananId, [])
    kisiSirasi.get(g.atananId).push({ g, sonGonderim })
  }
  for (const [kisiId, liste] of (sessiz ? [] : kisiSirasi)) {
    liste.sort((a, b) => Number(a.g.durum === 'islemde') - Number(b.g.durum === 'islemde') || (ONEM[b.g.oncelik] || 2) - (ONEM[a.g.oncelik] || 2) || a.sonGonderim - b.sonGonderim || a.g.zaman - b.g.zaman)
    const { g, sonGonderim } = liste[0]
    const tekrar = sonGonderim >= g.zaman
    const kalan = liste.length - 1
    gonderilen += await gonder(kisiye.get(kisiId), {
      baslik: (EMOJI[g.oncelik] || '⏰') + ' ' + g.baslik,
      govde: (g.durum === 'islemde' ? 'İşlemde — bitince uygulamada 2. tiki atın. ' : tekrar ? 'Hâlâ bekliyor — başladıysanız 1. tiki, bitirdiyseniz 2. tiki atın. ' : '') + (g.aciklama || `${g.olusturanAd || ''} verdi · ${saatYaz(g.zaman)}`) + (kalan ? ` (sırada ${kalan} görev daha)` : ''),
      tag: 'gorev-' + g.id,
      link: ADRES
    }, gecersizler)
    son[g.id] = simdi
  }

  for (const g of gorevler) {
    if (!g || !g.id) continue
    // Başkasına verilen göreve başlanınca (1. tik) veren kişiye bir kez haber
    if (g.durum === 'islemde' && g.olusturanId && g.olusturanId !== g.atananId && !baslamaBildirildi[g.id] && Number(g.baslama || 0) > simdi - 24 * 3600e3) {
      if (sessiz) { baslamaBildirildi[g.id] = simdi; continue } // gece biriktirip sabah yağdırmasın
      const a1 = Array.isArray(g.asamalar) && g.asamalar[0] ? `1. aşama (${g.asamalar[0]}) yapıldı` : 'işleme aldı'
      gonderilen += await gonder(kisiye.get(g.olusturanId), {
        baslik: `▶️ ${g.baslayanAd || g.atananAd} ${a1}`,
        govde: g.baslik,
        tag: 'basla-' + g.id,
        link: ADRES
      }, gecersizler)
      baslamaBildirildi[g.id] = simdi
    }
    // Başkasına verilen görev tamamlanınca veren kişiye haber
    if (g.durum === 'tamamlandi' && g.olusturanId && g.olusturanId !== g.atananId && !tamamBildirildi[g.id] && Number(g.tamamlanma || 0) > simdi - 24 * 3600e3) {
      if (sessiz) { tamamBildirildi[g.id] = simdi; continue }
      gonderilen += await gonder(kisiye.get(g.olusturanId), {
        baslik: `✅ ${g.tamamlayanAd || g.atananAd} tamamladı`,
        govde: g.baslik,
        tag: 'tamam-' + g.id,
        link: ADRES
      }, gecersizler)
      tamamBildirildi[g.id] = simdi
    }
  }

  // Durum belgesini küçük tut: artık olmayan görevlerin kayıtlarını at
  const varolan = new Set(gorevler.map((g) => g.id))
  Object.keys(son).forEach((id) => { if (!varolan.has(id)) delete son[id] })
  Object.keys(tamamBildirildi).forEach((id) => { if (!varolan.has(id)) delete tamamBildirildi[id] })
  Object.keys(baslamaBildirildi).forEach((id) => { if (!varolan.has(id)) delete baslamaBildirildi[id] })
  await durumRef.set({ son, tamamBildirildi, baslamaBildirildi, sonCalisma: simdi })
  await gecersizleriSil(gecersizler)
  if (gonderilen) logger.info(`${gonderilen} hatırlatma gönderildi`)
}

async function gunlukOzet() {
  const simdi = Date.now()
  const [gorevler, kisiye] = await Promise.all([gorevleriOku(), tokenlariOku()])
  const gunSonu = simdi + 15 * 3600e3
  const gecersizler = new Set()
  for (const [kisiId, tokenlar] of kisiye) {
    const benim = gorevler.filter((g) => g.atananId === kisiId && (g.durum === 'bekliyor' || g.durum === 'islemde'))
    const geciken = benim.filter((g) => g.zaman <= simdi)
    const bugun = benim.filter((g) => g.zaman > simdi && g.zaman <= gunSonu)
    if (!geciken.length && !bugun.length) continue
    const ilkler = [...geciken, ...bugun].slice(0, 3).map((g) => '• ' + g.baslik).join('\n')
    await gonder(tokenlar, {
      baslik: `☀️ Bugün ${bugun.length} görev${geciken.length ? `, ${geciken.length} geciken` : ''}`,
      govde: ilkler,
      tag: 'gunluk-ozet',
      link: ADRES
    }, gecersizler)
  }
  await gecersizleriSil(gecersizler)
}

/** Türkiye saati */
function istanbul() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(new Date()).map((x) => [x.type, x.value]))
  return { gun: `${p.year}-${p.month}-${p.day}`, saat: Number(p.hour) % 24, dakika: Number(p.minute) }
}

/** 09:30'dan sonra günde bir kez dünün Meta raporu; hata olursa 30 dakikada bir, en fazla 6 kez dener */
async function metaRaporu(t) {
  if (!process.env.META_TOKEN) return
  if (t.saat * 60 + t.dakika < 9 * 60 + 30) return
  const ref = db.doc(`${KOK}/meta/meta-rapor-durum`)
  const d = (await ref.get()).data() || {}
  if (d.gun === t.gun && (d.tamam || Number(d.deneme || 0) >= 6 || Date.now() - Number(d.sonDeneme || 0) < 30 * 60e3)) return
  const deneme = d.gun === t.gun ? Number(d.deneme || 0) + 1 : 1
  const { metaRaporuOlustur, gunKaydir } = require('./meta-rapor')
  try {
    const sonuc = await metaRaporuOlustur({ db, KOK, dun: gunKaydir(t.gun, -1), tokenlariOku, kullanicilariOku, gonder, gecersizleriSil, siteMaliyet: () => require('./site-maliyet').siteMaliyetOzeti({ b, http: istekAt, listeOku }) })
    await ref.set({ gun: t.gun, tamam: true, deneme, sonDeneme: Date.now(), sonuc })
    console.log('Meta raporu hazır:', JSON.stringify(sonuc))
  } catch (e) {
    await ref.set({ gun: t.gun, tamam: false, deneme, sonDeneme: Date.now(), hata: String(e.message || e).slice(0, 500) })
    console.error('Meta raporu hazırlanamadı:', e.message || e)
  }
}

const BASLANGIC = Date.now()
const bekle = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)))

/** Uygulamada onaylanmış müşteri cevaplarını Trendyol'a gönderir (dakikada bir) */
async function cevaplariGonder() {
  const { onaylananlariGonder } = require('./musteri-sorulari')
  const o = await onaylananlariGonder({ b, http: istekAt }).catch((e) => { console.error('Cevap gönderme:', e.message || e); return null })
  if (o && (o.gonderilen || o.hata)) console.log(`Müşteri cevapları: ${o.gonderilen} gönderildi, ${o.hata} hata`)
}

/** Alarm, müşteri soruları ve WhatsApp: biri hata verse de diğerleri çalışır. Kayda yalnızca sayılar yazılır. */
async function ekIsler() {
  const ortak = { db, KOK, b, http: istekAt, t: istanbul(), listeOku, tokenlariOku, kullanicilariOku, gonder, gecersizleriSil }
  const calistir = async (ad, f) => {
    try { const o = await f(); if (o && !o.atlandi) console.log(`${ad}:`, JSON.stringify(o)) } catch (e) { console.error(`${ad}:`, e.message || e) }
  }
  await calistir('Geciken sipariş alarmı', () => require('./gecikme-alarm').gecikmeAlarmi(ortak))
  await calistir('Müşteri soruları', () => require('./musteri-sorulari').sorulariYenile(ortak))
  await calistir('WhatsApp', () => require('./whatsapp-kargo').whatsappKargo(ortak))
}

/**
 * Trendyol ve ikas siparişlerini buluta çeker (bilgisayar kapalıyken de).
 * Açık modda iş boyunca dakikada bir tur atar; iş 5 dakikada bir yeniden başladığı için
 * telefondaki liste yaklaşık 1 dakika içinde güncel kalır. İşin 5 dakikalık süre sınırına
 * takılmamak için turlar işin başından itibaren en fazla ~4 dakika sürer.
 */
async function siparisler() {
  let mod = String(process.env.SIPARIS_SUNUCU || '').trim().toLowerCase()
  if (!mod) { try { mod = String(require('./siparis-ayar.json').mod || '').trim().toLowerCase() } catch { mod = '' } }
  if (mod !== 'deneme' && mod !== 'acik') { await cevaplariGonder(); return }
  const { siparisleriYenile } = require('./siparis-cek')
  const bitis = BASLANGIC + 4 * 60e3
  const onbellek = {}
  let tur = 0, yazilan = 0
  const hatalar = new Set()
  for (;;) {
    const turBasi = Date.now()
    const o = await siparisleriYenile({ db, KOK, FieldValue: admin.firestore.FieldValue, mod, onbellek, hizli: tur > 0 })
      .catch((e) => ({ hatalar: [String(e.message || e)] , trendyolYeni: 0, ikasYeni: 0 }))
    await cevaplariGonder()
    if (o.atlandi) return
    tur += 1
    yazilan += o.yazilan || 0
    // Depo herkese açık: kayda yalnızca sayılar yazılır
    if (tur === 1) console.log(`Siparişler (${o.mod}): Trendyol ${o.trendyolYeni} yeni / ${o.trendyolToplam} toplam, ${o.trendyolAcik} açık; ikas ${o.ikasYeni} yeni / ${o.ikasToplam} toplam`)
    else if (o.trendyolYeni || o.ikasYeni) console.log(`Siparişler tur ${tur}: Trendyol ${o.trendyolYeni} yeni, ikas ${o.ikasYeni} yeni`)
    ;(o.hatalar || []).forEach((h) => { if (!hatalar.has(h)) { hatalar.add(h); console.error('Sipariş hatası:', h) } })
    if (mod !== 'acik') return
    const sonraki = turBasi + 60e3
    if (sonraki + 30e3 > bitis) break
    await bekle(sonraki - Date.now())
  }
  console.log(`Siparişler: ${tur} tur, ${yazilan} kez buluta yazıldı`)
}

/**
 * Telefon widget'ı için küçük satış özeti (meta/widget-ozet). Uygulamadaki Özet ekranıyla aynı hesap:
 * ciro TL, iptal/iade hariç; hazırlanacak = kargoya verilmemiş siparişler. 10 dakikada bir yazılır.
 */
const TY_HAZIRLANACAK = ['Created', 'Approved', 'ReadyToShip', 'Picking', 'Invoiced']
const TY_CIRO_DISI = ['Cancelled', 'UnSupplied', 'Awaiting', 'UnPacked', 'Returned', 'UnDeliveredAndReturned']
const IK_ACIK = ['UNFULFILLED', 'READY_FOR_SHIPMENT', 'PARTIALLY_FULFILLED', 'PARTIALLY_READY_FOR_SHIPMENT', 'READY_FOR_PICK_UP']
const IK_KAPALI = ['CANCELLED', 'REFUNDED', 'DRAFT', 'WAITING_UPSELL_ACTION', 'REFUND_REQUESTED']
const gunTr = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms))
const msYap = (x) => (typeof x === 'number' ? x : Date.parse(x) || 0)

async function widgetOzeti() {
  const ref = db.doc(`${KOK}/meta/widget-ozet`)
  const once = (await ref.get()).data()
  if (once && Date.now() - Number(once.zaman || 0) < 9 * 60e3) return
  const [ty, ik] = await Promise.all([listeOku('trendyol-siparisler'), listeOku('ikas-siparisler')])
  const bugun = gunTr(Date.now())
  const ay = bugun.slice(0, 7)
  const o = { bugun: { ciro: 0, siparis: 0, trendyol: { ciro: 0, siparis: 0 }, site: { ciro: 0, siparis: 0 } }, ay: { ciro: 0, siparis: 0 }, hazirlanacak: { toplam: 0, trendyol: 0, site: 0 } }
  for (const s of ty) {
    if (!s) continue
    const g = gunTr(Number(s.siparisTarihi) || 0)
    const sayilir = !TY_CIRO_DISI.includes(s.statu) && (s.paraBirimi || 'TRY') === 'TRY'
    const tutar = Number(s.toplamTutar) || 0
    if (sayilir && g.startsWith(ay)) { o.ay.ciro += tutar; o.ay.siparis++ }
    if (sayilir && g === bugun) { o.bugun.ciro += tutar; o.bugun.siparis++; o.bugun.trendyol.ciro += tutar; o.bugun.trendyol.siparis++ }
    if (TY_HAZIRLANACAK.includes(s.statu)) { o.hazirlanacak.toplam++; o.hazirlanacak.trendyol++ }
  }
  for (const s of ik) {
    if (!s) continue
    const g = gunTr(msYap(s.orderedAt))
    const sayilir = !/cancel|refund|iptal/i.test(String(s.status))
    const tutar = Number(s.totalFinalPrice) || 0
    if (sayilir && g.startsWith(ay)) { o.ay.ciro += tutar; o.ay.siparis++ }
    if (sayilir && g === bugun) { o.bugun.ciro += tutar; o.bugun.siparis++; o.bugun.site.ciro += tutar; o.bugun.site.siparis++ }
    if (s.paketDurumu && IK_ACIK.includes(s.paketDurumu) && !IK_KAPALI.includes(s.status)) { o.hazirlanacak.toplam++; o.hazirlanacak.site++ }
  }
  const yuvarla = (x) => Math.round(x)
  o.bugun.ciro = yuvarla(o.bugun.ciro); o.bugun.trendyol.ciro = yuvarla(o.bugun.trendyol.ciro); o.bugun.site.ciro = yuvarla(o.bugun.site.ciro); o.ay.ciro = yuvarla(o.ay.ciro)
  await ref.set({ ...o, gun: bugun, zaman: Date.now() })
  // Depo herkese açık: kayda yalnızca "yazıldı" yazılır, rakam yazılmaz
  console.log('Widget özeti yazıldı')
}

async function main() {
  await hatirlat()
  await metaRaporu(istanbul()).catch((e) => console.error('Meta raporu:', e))
  const t = istanbul()
  if (t.saat >= 9 && t.saat < 12) {
    const ref = db.doc(`${KOK}/meta/gunluk-ozet`)
    const son = (await ref.get()).data()?.gun
    if (son !== t.gun) { await gunlukOzet(); await ref.set({ gun: t.gun, zaman: Date.now() }); console.log('Günlük özet gönderildi') }
  }
  await widgetOzeti().catch((e) => console.error('Widget özeti:', e.message || e))
  await ekIsler()
  // En sonda: açık modda işin kalan süresi boyunca dakikada bir sipariş çeker
  await siparisler().catch((e) => console.error('Siparişler:', e.message || e))
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1) })
