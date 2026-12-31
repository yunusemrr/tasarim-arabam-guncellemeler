/**
 * Tasarım Arabam — Siparişleri sunucuda yenileme (bilgisayardan bağımsız)
 *
 * Görev hatırlatıcısıyla aynı GitHub işinde çalışır. İş her 5 dakikada bir başlar; açık modda
 * iş içinde dakikada bir sipariş çekilir (calistir.js döngüsü), böylece liste neredeyse anlık kalır.
 * İşin ilk turunda ikas listesinin tamamı çekilir; sonraki turlarda yalnızca en yeni 100 sipariş
 * çekilip listeye işlenir. Değişiklik yoksa buluta hiç dokunulmaz (ücretsiz kota için).
 *
 * Ne yapar:
 *   - Trendyol: masaüstü programın yaptığı gibi her mağazanın son 2 günde güncellenen paketlerini çeker,
 *     buluttaki "trendyol-siparisler" listesiyle birleştirir (60 günden eskileri atar).
 *   - ikas: tüm sipariş listesini çeker ve "ikas-siparisler" listesini yeniler (masaüstüyle aynı biçim).
 *   - Telefonlar buluttaki listeyi canlı dinlediği için yeni siparişler kendiliğinden görünür.
 *
 * Ne yapmaz:
 *   - Stoktan düşmez. Stok düşümü masaüstü programda kalır; program açıldığında buluttan gelen
 *     yeni siparişleri de görüp eksik kalanları düşer (düşülen satırlar ayrı listede tutuluyor).
 *
 * Açma/kapama: hatirlatici/siparis-ayar.json içindeki "mod" (ya da SIPARIS_SUNUCU ortam değişkeni)
 *   kapali       : hiçbir şey yapmaz
 *   deneme       : siparişleri çeker, sadece sayıları yazar, buluta hiçbir şey kaydetmez
 *   acik         : siparişleri çeker ve buluta kaydeder
 *
 * Depo herkese açık olduğu için kayıtlara (log) müşteri adı, adres, sipariş numarası yazılmaz; yalnızca sayılar.
 */
const https = require('https')

const ARALIK_MS = 45 * 1000 // aynı anda iki iş çalışmasın diye
const PARCA = 250_000 // masaüstüyle aynı: Firestore belge sınırı 1 MB
const SAKLA_GUN = 60
const CIHAZ = { cihaz: 'sunucu-github', cihazAdi: 'Sunucu (GitHub)' }

// ---------- Yardımcılar ----------

function istekAt({ host, path, method = 'GET', headers = {}, body, form = false }) {
  return new Promise((resolve) => {
    const payload = body ? (form ? new URLSearchParams(body).toString() : JSON.stringify(body)) : ''
    const req = https.request({
      host, path, method, timeout: 30000,
      headers: {
        Accept: 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload), 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' } : {}),
        ...headers
      }
    }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => {
        const status = res.statusCode || 0
        let data = null
        try { data = raw ? JSON.parse(raw) : null } catch { resolve({ ok: false, status, error: `cevap okunamadı (HTTP ${status})` }); return }
        if (status >= 200 && status < 300) resolve({ ok: true, status, data })
        else resolve({ ok: false, status, error: `HTTP ${status}` })
      })
    })
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, status: 0, error: 'zaman aşımı' }) })
    req.on('error', (e) => resolve({ ok: false, status: 0, error: e.code || 'bağlantı hatası' }))
    if (payload) req.write(payload)
    req.end()
  })
}

const bekle = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------- Trendyol (masaüstü: electron/main.js + src/services/trendyolService.ts ile aynı) ----------

async function trendyolGet(ayar, yol, query, http) {
  const params = new URLSearchParams()
  Object.entries(query).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') params.append(k, String(v)) })
  const sellerId = String(ayar.sellerId).trim()
  const auth = Buffer.from(`${String(ayar.apiKey).trim()}:${String(ayar.apiSecret).trim()}`).toString('base64')
  const r = await http({
    host: ayar.stage ? 'stageapigw.trendyol.com' : 'apigw.trendyol.com',
    path: yol.replace('{sellerId}', sellerId) + '?' + params.toString(),
    headers: { Authorization: `Basic ${auth}`, 'User-Agent': `${sellerId} - SelfIntegration` }
  })
  if (!r.ok) throw new Error(`Trendyol ${r.error}`)
  return r.data
}

function satirlariCevir(lines) {
  if (!Array.isArray(lines)) return []
  return lines.map((l) => ({
    urunAdi: l?.productName ?? '',
    barkod: l?.barcode ?? '',
    stokKodu: l?.stockCode ?? '',
    adet: Number(l?.quantity ?? 0),
    birimFiyat: Number(l?.lineUnitPrice ?? l?.lineGrossAmount ?? 0),
    renk: l?.productColor ?? '',
    beden: l?.productSize ?? '',
    iptal: String(l?.orderLineItemStatusName ?? '').toLowerCase() === 'cancelled'
  }))
}

/** Trendyol orderDate'i GMT+3 saatini UTC gibi gönderiyor (masaüstü: TRENDYOL_SAAT_FARKI_MS) */
const SAAT_FARKI_MS = 3 * 3600e3

function trendyolSiparisiCevir(p) {
  const ad = [p?.customerFirstName, p?.customerLastName].filter(Boolean).join(' ').trim()
  return {
    paketId: Number(p?.id ?? p?.shipmentPackageId ?? 0),
    siparisNo: String(p?.orderNumber ?? ''),
    musteriAdi: ad || (p?.shipmentAddress?.fullName ?? 'İsimsiz müşteri'),
    siparisTarihi: p?.orderDate ? Number(p.orderDate) - SAAT_FARKI_MS : 0,
    tarihDuzeltildi: true,
    sonGuncelleme: Number(p?.lastModifiedDate ?? p?.originShipmentDate ?? p?.orderDate ?? 0),
    brutTutar: Number(p?.packageGrossAmount ?? p?.packageTotalPrice ?? 0),
    statu: String(p?.shipmentPackageStatus ?? p?.status ?? ''),
    kargoFirmasi: p?.cargoProviderName ?? '',
    kargoTakipNo: p?.cargoTrackingNumber ? String(p.cargoTrackingNumber) : '',
    kargoTakipLinki: p?.cargoTrackingLink ?? '',
    tahminiTeslimat: p?.estimatedDeliveryEndDate ? Number(p.estimatedDeliveryEndDate) : null,
    // En geç kargoya teslim anı (gerçek zaman damgası; ek süre tanımlandıysa o geçerli)
    sonKargolama: Number(p?.extendedAgreedDeliveryDate || p?.agreedDeliveryDate || 0) || null,
    toplamTutar: Number(p?.packageTotalPrice ?? p?.totalPrice ?? 0),
    toplamIndirim: Number(p?.packageTotalDiscount ?? p?.totalDiscount ?? 0),
    paraBirimi: p?.currencyCode ?? 'TRY',
    sehir: p?.shipmentAddress?.city ?? '',
    ilce: p?.shipmentAddress?.district ?? '',
    faturaDurumu: p?.invoiceStatus ?? '',
    satirlar: satirlariCevir(p?.lines)
  }
}

/** Son 2 günde güncellenen paketler (masaüstündeki otomatik yenilemeyle aynı: durum filtresi yok) */
async function trendyolMagazaCek(ayar, http, simdi, beklemeMs = 350, gun = 2) {
  const endDate = simdi
  const startDate = simdi - gun * 24 * 3600e3 + (gun >= 14 ? 60e3 : 0) // Trendyol en fazla 14 günlük aralık veriyor
  const gorulen = new Map()
  let sayfa = 0, toplamSayfa = 1
  while (sayfa < toplamSayfa && sayfa < 25) {
    const data = await trendyolGet(ayar, '/integration/order/sellers/{sellerId}/orders', {
      page: sayfa, size: 200, orderByField: 'PackageLastModifiedDate', orderByDirection: 'DESC', startDate, endDate
    }, http)
    const icerik = Array.isArray(data?.content) ? data.content : []
    icerik.forEach((p) => {
      const s = trendyolSiparisiCevir(p)
      const eski = gorulen.get(siparisAnahtari(s))
      if (!eski || s.sonGuncelleme >= eski.sonGuncelleme) gorulen.set(siparisAnahtari(s), s)
    })
    toplamSayfa = Number(data?.totalPages ?? 1)
    sayfa += 1
    if (sayfa < toplamSayfa && sayfa < 25) await bekle(beklemeMs)
  }
  return [...gorulen.values()]
}

/** Masaüstüyle aynı: paket numarası henüz yoksa sipariş numarasıyla anahtarla */
function siparisAnahtari(s) { return s.paketId ? `p:${s.paketId}` : `s:${s.magazaId ?? ''}|${s.siparisNo}` }

/** Saati düzeltilmemiş eski kayıtlar (masaüstü: siparisTarihleriniDuzelt) */
function tarihleriDuzelt(liste) {
  return liste.map((s) => (s.tarihDuzeltildi ? s : { ...s, siparisTarihi: s.siparisTarihi ? s.siparisTarihi - SAAT_FARKI_MS : 0, tarihDuzeltildi: true }))
}

function trendyolBirlestir(mevcut, yeni, simdi) {
  const harita = new Map()
  // Masaüstündeki siparisleriBirlestir ile aynı kurallar
  const anahtar = siparisAnahtari
  tarihleriDuzelt(mevcut).forEach((s) => harita.set(anahtar(s), s))
  yeni.forEach((s) => {
    const eski = harita.get(anahtar(s))
    harita.set(anahtar(s), { ...s, magazaId: s.magazaId ?? eski?.magazaId, magazaAdi: s.magazaAdi ?? eski?.magazaAdi })
  })
  // Paketsiz (Approved) kayıt, paketli hâli gelince atılır; yoksa sipariş iki kez sayılır
  const paketli = new Set([...harita.values()].filter((s) => s.paketId).map((s) => s.siparisNo))
  const esik = simdi - SAKLA_GUN * 24 * 3600e3
  return [...harita.values()]
    .filter((s) => s.paketId || !paketli.has(s.siparisNo))
    .filter((s) => !s.siparisTarihi || s.siparisTarihi >= esik)
    .sort((a, b) => b.siparisTarihi - a.siparisTarihi)
}

// ---------- ikas (masaüstü: electron/main.js ikasSiparisleriGetir ile aynı) ----------

const IKAS_ACIK = ['UNFULFILLED', 'READY_FOR_SHIPMENT', 'PARTIALLY_FULFILLED', 'PARTIALLY_READY_FOR_SHIPMENT', 'READY_FOR_PICK_UP']
const IKAS_AYRINTILI = `query listOrder($pagination: PaginationInput, $sort: String) {
    listOrder(pagination: $pagination, sort: $sort) {
      count hasNext limit page
      data {
        id orderNumber orderedAt status totalFinalPrice orderPackageStatus
        customer { firstName lastName fullName }
        orderLineItems { quantity status variant { name sku barcodeList variantValues { variantTypeName variantValueName } } }
      }
    }
  }`
const IKAS_SADE = `query listOrder($pagination: PaginationInput, $sort: String) {
    listOrder(pagination: $pagination, sort: $sort) {
      count data { id orderNumber orderedAt status totalFinalPrice } hasNext limit page
    }
  }`

function ikasSadelestir(o) {
  const acik = IKAS_ACIK.includes(o.orderPackageStatus)
  const musteri = o.customer ? (o.customer.fullName || [o.customer.firstName, o.customer.lastName].filter(Boolean).join(' ')) : ''
  const kayit = { id: o.id, orderNumber: o.orderNumber, orderedAt: o.orderedAt, status: o.status, totalFinalPrice: o.totalFinalPrice }
  if (o.orderPackageStatus) kayit.paketDurumu = o.orderPackageStatus
  if (musteri) kayit.musteri = musteri
  if (acik && Array.isArray(o.orderLineItems)) {
    kayit.satirlar = o.orderLineItems.map((l) => ({
      urunAdi: l.variant?.name || '',
      varyant: (l.variant?.variantValues || []).map((v) => v.variantValueName).filter(Boolean).join(' / '),
      sku: l.variant?.sku || '',
      barkod: (l.variant?.barcodeList || [])[0] || '',
      adet: Number(l.quantity) || 0,
      durum: l.status || ''
    }))
  }
  return kayit
}

async function ikasToken({ clientId, clientSecret }, http) {
  const t = await http({
    host: 'api.myikas.com', path: '/api/admin/oauth/token', method: 'POST', form: true,
    body: { grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }
  })
  if (!t.ok || !t.data?.access_token) throw new Error(`ikas giriş ${t.error || 'anahtar alınamadı'}`)
  return t.data.access_token
}

/** @param {Function} [cevir] sipariş dönüştürücü (varsayılan: masaüstüyle aynı sade biçim) */
async function ikasCek(ayar, http, sayfaSiniri = 20, cevir = ikasSadelestir) {
  const token = await ikasToken(ayar, http)
  const sayfalar = async (query) => {
    const orders = []
    for (let page = 1; page <= sayfaSiniri; page += 1) {
      const r = await http({
        host: 'api.myikas.com', path: '/api/v2/admin/graphql', method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: { query, variables: { pagination: { limit: 100, page }, sort: '-orderedAt' } }
      })
      if (!r.ok) return { ok: false, error: `ikas ${r.error}` }
      if (r.data?.errors?.length) return { ok: false, sorguHatasi: true, error: 'ikas sorgu hatası' }
      const sonuc = r.data?.data?.listOrder
      if (!sonuc) return { ok: false, error: 'ikas beklenmeyen cevap' }
      orders.push(...(sonuc.data || []))
      if (!sonuc.hasNext || !(sonuc.data || []).length) break
    }
    return { ok: true, orders }
  }
  const a = await sayfalar(IKAS_AYRINTILI)
  if (a.ok) return a.orders.map(cevir)
  if (!a.sorguHatasi) throw new Error(a.error)
  const s = await sayfalar(IKAS_SADE)
  if (!s.ok) throw new Error(s.error)
  return s.orders
}

const zamanSayi = (x) => (typeof x === 'number' ? x : Date.parse(x) || 0)

/** Hızlı turda gelen en yeni siparişleri mevcut listeye işler (aynı id'yi günceller, yeniyi ekler) */
function ikasBirlestir(mevcut, yeni) {
  const harita = new Map()
  mevcut.forEach((o) => harita.set(o.id, o))
  yeni.forEach((o) => harita.set(o.id, o))
  return [...harita.values()]
    .sort((a, b) => zamanSayi(b.orderedAt) - zamanSayi(a.orderedAt))
    .slice(0, Math.max(mevcut.length, 2000))
}

// ---------- Bulut (masaüstü: src/bulut/senkron.ts ile aynı belge biçimi) ----------

function bulut(db, KOK, FieldValue) {
  const veriRef = (k) => db.doc(`${KOK}/veri/${k}`)
  const parcaRef = (k, i) => db.doc(`${KOK}/parcalar/${k}__${i}`)

  async function jsonOku(k, tx) {
    const get = (ref) => (tx ? tx.get(ref) : ref.get())
    const v = (await get(veriRef(k))).data()
    if (!v || v.silindi) return null
    if (typeof v.json === 'string') return v.json
    let s = ''
    for (let i = 0; i < Number(v.parca || 0); i++) {
      const p = (await get(parcaRef(k, i))).data()
      if (!p || p.surum !== v.surum) throw new Error('parça uyuşmadı')
      s += p.json
    }
    return s
  }
  const degerOku = async (k, varsayilan, tx) => {
    const j = await jsonOku(k, tx)
    if (j === null) return varsayilan
    try { return JSON.parse(j) } catch { return varsayilan }
  }

  /** Masaüstünün yazdığı gibi yazar: küçükse tek belge, büyükse 250.000 karakterlik parçalar */
  function yaz(tx, k, json) {
    const surum = Math.random().toString(36).slice(2)
    const ortak = { ...CIHAZ, zaman: FieldValue.serverTimestamp(), surum }
    if (json.length <= PARCA) { tx.set(veriRef(k), { ...ortak, json, parca: 0 }); return }
    let n = 0
    for (let i = 0; i * PARCA < json.length; i++, n++) tx.set(parcaRef(k, i), { json: json.slice(i * PARCA, (i + 1) * PARCA), surum })
    tx.set(veriRef(k), { ...ortak, parca: n })
  }

  /** Okuma ve yazma aynı işlemde: arada bir bilgisayar yazarsa Firestore işlemi baştan dener */
  async function guncelle(k, varsayilan, degistir) {
    return db.runTransaction(async (tx) => {
      const eskiJson = await jsonOku(k, tx)
      let eski = varsayilan
      if (eskiJson !== null) { try { eski = JSON.parse(eskiJson) } catch { eski = varsayilan } }
      const yeni = degistir(eski)
      const yeniJson = JSON.stringify(yeni)
      if (yeniJson === eskiJson) return { yazildi: false, eski, yeni }
      yaz(tx, k, yeniJson)
      return { yazildi: true, eski, yeni }
    })
  }

  return { degerOku, guncelle }
}

// ---------- Ana akış ----------

const ACIK_TRENDYOL = ['Created', 'Approved', 'ReadyToShip', 'Picking', 'Invoiced']

/**
 * @param {object} o
 * @param {'deneme'|'acik'} o.mod
 * @param {Function} [o.http] testler için
 * @param {object} [o.onbellek] aynı iş içindeki turlar arasında paylaşılan bellek
 * @param {boolean} [o.hizli] ilk turdan sonraki turlar: ayarlar bellekten, ikas yalnız ilk sayfa
 */
async function siparisleriYenile({ db, KOK, FieldValue, mod, http = istekAt, simdi = Date.now(), beklemeMs, onbellek = {}, hizli = false }) {
  if (mod !== 'deneme' && mod !== 'acik') return { atlandi: 'kapalı' }
  const durumRef = db.doc(`${KOK}/meta/siparis-sunucu`)
  if (!hizli) {
    const durum = (await durumRef.get()).data() || {}
    if (simdi - Number(durum.sonCalisma || 0) < ARALIK_MS) return { atlandi: 'erken' }
  }

  const b = bulut(db, KOK, FieldValue)
  const ozet = { mod, trendyolYeni: 0, trendyolToplam: 0, trendyolAcik: 0, ikasYeni: 0, ikasToplam: 0, yazilan: 0, hatalar: [] }

  // Mağaza bilgileri (masaüstü: App.tsx — liste boşsa tek "Ana mağaza"); işin ilk turunda okunur
  if (!hizli || !onbellek.ayar) {
    const liste = await b.degerOku('trendyol-magazalari', [])
    const tekil = await b.degerOku('trendyol-ayar', {})
    const magazalar = (Array.isArray(liste) && liste.length ? liste : [{ ...tekil, id: 'trendyol-ana', magazaAdi: 'Ana mağaza' }])
      .filter((m) => m && m.sellerId && m.apiKey && m.apiSecret)
    onbellek.ayar = { magazalar, ikasAyar: await b.degerOku('ikas-ayar', {}) }
  }
  const { magazalar, ikasAyar } = onbellek.ayar

  // 1) Trendyol
  const gelenler = []
  // Son kargolama tarihi sonradan eklendi: eski açık siparişlerde bu alan yoksa bir kez 14 günlük aralıkla çekip tamamla
  let gun = 2
  if (!hizli) {
    const mevcut = await b.degerOku('trendyol-siparisler', [])
    if (Array.isArray(mevcut) && mevcut.some((s) => ACIK_TRENDYOL.includes(s.statu) && s.sonKargolama === undefined && s.sonGuncelleme > simdi - 13 * 24 * 3600e3)) gun = 14
  }
  for (const [i, m] of magazalar.entries()) {
    try {
      const s = await trendyolMagazaCek(m, http, simdi, beklemeMs, gun)
      s.forEach((x) => gelenler.push({ ...x, magazaId: m.id, magazaAdi: m.magazaAdi }))
    } catch (e) {
      ozet.hatalar.push(`Trendyol mağaza ${i + 1}: ${e.message}`)
    }
  }
  if (gelenler.length) {
    const say = (eskiListe) => {
      const eskiler = new Set((Array.isArray(eskiListe) ? eskiListe : []).map((s) => s.paketId))
      return gelenler.filter((s) => !eskiler.has(s.paketId) && !['Cancelled', 'UnSupplied'].includes(s.statu)).length
    }
    const bellek = onbellek.trendyol
    // Son yazdığımız/okuduğumuz listeye göre değişiklik yoksa buluta dokunma
    const degismedi = hizli && bellek && JSON.stringify(trendyolBirlestir(bellek, gelenler, simdi)) === JSON.stringify(bellek)
    if (degismedi) {
      ozet.trendyolToplam = bellek.length
      ozet.trendyolAcik = bellek.filter((s) => ACIK_TRENDYOL.includes(s.statu)).length
    } else if (mod === 'acik') {
      const r = await b.guncelle('trendyol-siparisler', [], (eski) => trendyolBirlestir(Array.isArray(eski) ? eski : [], gelenler, simdi))
      onbellek.trendyol = r.yeni
      if (r.yazildi) ozet.yazilan += 1
      ozet.trendyolYeni = say(r.eski)
      ozet.trendyolToplam = r.yeni.length
      ozet.trendyolAcik = r.yeni.filter((s) => ACIK_TRENDYOL.includes(s.statu)).length
    } else {
      const eski = await b.degerOku('trendyol-siparisler', [])
      ozet.trendyolYeni = say(eski)
      ozet.trendyolToplam = trendyolBirlestir(Array.isArray(eski) ? eski : [], gelenler, simdi).length
    }
  }

  // 2) ikas
  if (ikasAyar && ikasAyar.clientId && ikasAyar.clientSecret) {
    try {
      const tam = !hizli || !onbellek.ikas
      const orders = await ikasCek(ikasAyar, http, tam ? 20 : 1)
      const say = (eskiListe) => {
        const eskiler = new Set((Array.isArray(eskiListe) ? eskiListe : []).map((o) => o.id))
        return orders.filter((o) => !eskiler.has(o.id)).length
      }
      // ikas bazen boş liste döndürebilir; buluttaki listeyi boşla ezmeyelim
      if (!orders.length) ozet.hatalar.push('ikas boş liste döndü, kaydedilmedi')
      else if (!tam && JSON.stringify(ikasBirlestir(onbellek.ikas, orders)) === JSON.stringify(onbellek.ikas)) {
        ozet.ikasToplam = onbellek.ikas.length
      } else if (mod === 'acik') {
        const r = await b.guncelle('ikas-siparisler', [], (eski) => (tam ? orders : ikasBirlestir(Array.isArray(eski) ? eski : [], orders)))
        onbellek.ikas = r.yeni
        if (r.yazildi) ozet.yazilan += 1
        ozet.ikasYeni = say(r.eski)
        ozet.ikasToplam = r.yeni.length
      } else {
        ozet.ikasToplam = orders.length
        ozet.ikasYeni = say(await b.degerOku('ikas-siparisler', []))
      }
    } catch (e) {
      ozet.hatalar.push(e.message)
    }
  }

  // Durum belgesi: işin ilk turunda, bir şey yazıldığında ya da hata olduğunda (gereksiz yazmayalım)
  if (!hizli || ozet.yazilan || ozet.hatalar.length) {
    await durumRef.set({
      sonCalisma: simdi,
      mod,
      trendyolYeni: ozet.trendyolYeni,
      ikasYeni: ozet.ikasYeni,
      hatalar: ozet.hatalar.slice(0, 5)
    })
  }
  return ozet
}

module.exports = { siparisleriYenile, istekAt, bulut, ikasCek, ikasToken, ACIK_TRENDYOL, IKAS_ACIK, _test: { trendyolBirlestir, trendyolSiparisiCevir, ikasSadelestir, ikasBirlestir } }
