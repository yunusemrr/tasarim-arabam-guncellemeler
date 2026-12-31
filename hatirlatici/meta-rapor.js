/**
 * Tasarım Arabam — Günlük Meta reklam raporu
 *
 * Hatırlatıcıyla birlikte (her 5 dk) çalışır; Türkiye saatiyle 09:30'dan sonra günde bir kez:
 *   1. Meta'dan (Atike Akin reklam hesabı) dünün, önceki günün, son 7 günün ve ay başından bu yana verileri çeker
 *   2. Kampanya kırılımını çıkarır
 *   3. Yapay zekâya (Gemini — uygulamadaki asistan anahtarı) yorum ve öneri yazdırır
 *   4. Raporu Firestore'a kaydeder (uygulamadaki "Meta Reklam" sayfası buradan okur)
 *   5. Yöneticilere ve "Meta reklam raporu" yetkisi olanlara telefon bildirimi gönderir
 *
 * Gerekli GitHub secret: META_TOKEN (Meta İşletme ayarları › Sistem kullanıcıları › ads_read izinli anahtar)
 * İsteğe bağlı: META_HESAP (reklam hesabı numarası "act_123..." ya da adının bir parçası; varsayılan "atike")
 */
const GRAPH = 'https://graph.facebook.com/v23.0'
// Bildirimler Görevler uygulamasından kaydedildiği için (iPhone) rapor da orada açılır
const PANEL = 'https://tasarim-arabam-panel.web.app/gorevler/?sayfa=reklam'

const sayi = (x) => (x === undefined || x === null || x === '' ? 0 : Number(x) || 0)
const yuvarla = (x, b = 2) => Math.round(x * 10 ** b) / 10 ** b

async function graph(token, yol, params = {}) {
  const u = new URL(GRAPH + yol)
  Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, typeof v === 'string' ? v : JSON.stringify(v)))
  u.searchParams.set('access_token', token)
  const r = await fetch(u)
  const j = await r.json().catch(() => ({}))
  if (j.error) {
    const e = new Error(`Meta: ${j.error.message} (kod ${j.error.code}${j.error.error_subcode ? '/' + j.error.error_subcode : ''})`)
    e.kod = j.error.code
    throw e
  }
  return j
}

/** Gün ekle/çıkar: "YYYY-MM-DD" */
function gunKaydir(gun, n) {
  const d = new Date(gun + 'T12:00:00Z')
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

/** actions / action_values listesini {tur: deger} sözlüğüne çevirir */
function aksiyonlar(liste) {
  const s = {}
  for (const a of liste || []) s[a.action_type] = sayi(a.value)
  return s
}
const ilk = (s, ...turler) => { for (const t of turler) if (s[t] !== undefined) return s[t]; return 0 }

const SATIS = ['omni_purchase', 'purchase', 'offsite_conversion.fb_pixel_purchase', 'onsite_web_purchase']
const SEPET = ['omni_add_to_cart', 'add_to_cart', 'offsite_conversion.fb_pixel_add_to_cart']
const ODEME = ['omni_initiated_checkout', 'initiate_checkout', 'offsite_conversion.fb_pixel_initiate_checkout']
const MESAJ = ['onsite_conversion.messaging_conversation_started_7d']

/** Bir insights satırını sade metriklere çevirir */
function metrik(r) {
  if (!r) return null
  const a = aksiyonlar(r.actions)
  const v = aksiyonlar(r.action_values)
  const harcama = sayi(r.spend)
  const ciro = ilk(v, ...SATIS)
  const tiklama = sayi(r.inline_link_clicks ?? r.clicks)
  const gosterim = sayi(r.impressions)
  const satis = ilk(a, ...SATIS)
  // Satış dışındaki öne çıkan sonuçlar (profil ziyareti, mesaj, video izleme vb.) yapay zekâ görsün diye
  const digerSonuclar = Object.entries(a)
    .filter(([k]) => !/purchase|add_to_cart|checkout|link_click|landing_page_view|post_engagement|page_engagement|view_content|messaging_conversation_started/.test(k))
    .sort((x, y) => y[1] - x[1]).slice(0, 6)
    .reduce((o, [k, n]) => ((o[k] = n), o), {})
  return {
    harcama: yuvarla(harcama),
    gosterim,
    erisim: sayi(r.reach),
    siklik: yuvarla(sayi(r.frequency)),
    tiklama,
    tbo: gosterim ? yuvarla((tiklama / gosterim) * 100) : 0, // tıklama oranı %
    tbm: tiklama ? yuvarla(harcama / tiklama) : 0, // tıklama başı maliyet
    bgbm: yuvarla(sayi(r.cpm)), // bin gösterim maliyeti
    sayfaGoruntuleme: ilk(a, 'landing_page_view', 'omni_landing_page_view'),
    sepete: ilk(a, ...SEPET),
    odeme: ilk(a, ...ODEME),
    satis,
    ciro: yuvarla(ciro),
    roas: harcama ? yuvarla(ciro / harcama) : 0,
    satisBasiMaliyet: satis ? yuvarla(harcama / satis) : 0,
    mesaj: ilk(a, ...MESAJ),
    digerSonuclar
  }
}

const ALANLAR = 'spend,impressions,reach,frequency,clicks,inline_link_clicks,cpm,actions,action_values'

async function hesapBul(token) {
  const istenen = (process.env.META_HESAP || 'atike').toLocaleLowerCase('tr-TR')
  const j = await graph(token, '/me/adaccounts', { fields: 'name,account_id,currency,timezone_name,account_status', limit: '200' })
  const liste = j.data || []
  const h = liste.find((x) => x.id === istenen || x.account_id === istenen.replace('act_', ''))
    || liste.find((x) => (x.name || '').toLocaleLowerCase('tr-TR').includes(istenen))
  if (!h) throw new Error(`Reklam hesabı bulunamadı ("${istenen}"). Anahtarın görebildiği hesaplar: ${liste.map((x) => x.name).join(', ') || 'yok'}`)
  return h
}

async function veriCek(token, hesap, dun) {
  const id = hesap.id // act_...
  const ayBasi = dun.slice(0, 8) + '01'
  const yediGunOnce = gunKaydir(dun, -6)
  const [gunluk, ay, kampanya, kampanya7] = await Promise.all([
    graph(token, `/${id}/insights`, { level: 'account', fields: ALANLAR, time_range: { since: gunKaydir(dun, -13), until: dun }, time_increment: '1', limit: '40' }),
    graph(token, `/${id}/insights`, { level: 'account', fields: ALANLAR, time_range: { since: ayBasi, until: dun } }),
    graph(token, `/${id}/insights`, { level: 'campaign', fields: 'campaign_id,campaign_name,objective,' + ALANLAR, time_range: { since: dun, until: dun }, limit: '100' }),
    graph(token, `/${id}/insights`, { level: 'campaign', fields: 'campaign_id,campaign_name,objective,' + ALANLAR, time_range: { since: yediGunOnce, until: dun }, limit: '100' })
  ])
  const gunler = (gunluk.data || []).map((r) => ({ tarih: r.date_start, ...metrik(r) })).sort((a, b) => a.tarih.localeCompare(b.tarih))
  const bul = (t) => gunler.find((g) => g.tarih === t) || null
  const topla = (liste) => {
    const t = { harcama: 0, ciro: 0, satis: 0, tiklama: 0, gosterim: 0 }
    liste.forEach((g) => { t.harcama += g.harcama; t.ciro += g.ciro; t.satis += g.satis; t.tiklama += g.tiklama; t.gosterim += g.gosterim })
    return { ...t, harcama: yuvarla(t.harcama), ciro: yuvarla(t.ciro), roas: t.harcama ? yuvarla(t.ciro / t.harcama) : 0 }
  }
  const son7 = gunler.filter((g) => g.tarih >= yediGunOnce)
  const onceki7 = gunler.filter((g) => g.tarih < yediGunOnce)
  const kampanyaCevir = (j) => (j.data || [])
    .map((r) => ({ id: r.campaign_id, ad: r.campaign_name, amac: r.objective || '', ...metrik(r) }))
    .filter((k) => k.harcama > 0 || k.gosterim > 0)
    .sort((a, b) => b.harcama - a.harcama)
  const kampanyalar = kampanyaCevir(kampanya)
  return {
    dun: bul(dun) || metrik({}),
    onceki: bul(gunKaydir(dun, -1)),
    son7: topla(son7),
    onceki7: topla(onceki7),
    ay: { ...metrik((ay.data || [])[0] || {}), gunSayisi: Number(dun.slice(8, 10)) },
    gunler: son7.map((g) => ({ tarih: g.tarih, harcama: g.harcama, ciro: g.ciro, satis: g.satis, tiklama: g.tiklama, roas: g.roas })),
    kampanyalar,
    kampanyalar7: kampanyaCevir(kampanya7)
  }
}

/* --------------------------- Yapay zekâ yorumu --------------------------- */

async function geminiAnahtari(db, KOK) {
  try {
    const j = JSON.parse((await db.doc(`${KOK}/meta/ai`).get()).data()?.json || '{}')
    return String(j.gemini || '').trim()
  } catch { return '' }
}

async function geminiModeli(db, KOK) {
  try {
    const v = (await db.doc(`${KOK}/veri/asistan-ayar`).get()).data()
    const a = JSON.parse(v?.json || '{}')
    return String(a.geminiModel || '').trim()
  } catch { return '' }
}

const TALIMAT = `Sen Tasarım Arabam'ın dijital reklam danışmanısın. Tasarım Arabam; direksiyon kılıfı, koltuk minderi, dikiz aynası süsü gibi kadınlara yönelik dekoratif araç aksesuarları üreten ve tasarimarabam.com (ikas) ile Trendyol'da satan bir Türk işletmesi. Hedef kitle araç kullanan 25-45 yaş kadınlar. Bazı kampanyalar satış değil Instagram profil ziyareti/takipçi amaçlıdır; onları ROAS ile değil kendi amaçlarının sonucuyla değerlendir.

Sana Meta reklam verileri JSON olarak verilecek (para birimi hesabın para birimi; tbo = tıklama oranı %, tbm = tıklama başı maliyet, bgbm = bin gösterim maliyeti, roas = ciro/harcama). Dünü; önceki günle ve son 7 günü önceki 7 günle karşılaştır, kampanyaları tek tek değerlendir.

Kurallar:
- Türkçe, sade, reklamdan anlamayan bir işletme sahibinin anlayacağı dille yaz; teknik terimi kullanırsan parantezle açıkla.
- Somut ol: kampanya adı ve rakam ver. Uydurma veri kullanma; veri yoksa söyle.
- Öneriler bugün uygulanabilir adımlar olsun (ör. "X kampanyasının bütçesini %20 artır", "Y reklamını durdur, Z görselini dene").
- Tek günlük dalgalanmaya aşırı tepki verme; 7 günlük eğilimi esas al.

Yalnızca şu JSON'u döndür:
{"ozet":"2-3 cümlelik genel durum","iyi":["iyi giden en fazla 3 şey"],"dikkat":["dikkat edilmesi gereken en fazla 3 şey"],"oneriler":["en fazla 4 somut öneri"]}`

async function yorumYaz(db, KOK, rapor) {
  const anahtar = await geminiAnahtari(db, KOK)
  if (!anahtar) return { yorum: null, hata: 'Yapay zekâ anahtarı yok (Asistan › Ayarlar).' }
  const ayar = await geminiModeli(db, KOK)
  const modeller = [...new Set([ayar, 'gemini-2.5-flash'].filter(Boolean))]
  const girdi = { hesap: rapor.hesap.ad, paraBirimi: rapor.hesap.paraBirimi, tarih: rapor.tarih, dun: rapor.dun, oncekiGun: rapor.onceki, son7Gun: rapor.son7, onceki7Gun: rapor.onceki7, ayBasindanBeri: rapor.ay, gunGun: rapor.gunler, kampanyalarDun: rapor.kampanyalar.slice(0, 15) }
  let sonHata = ''
  for (const model of modeller) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': anahtar },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: TALIMAT }] },
          contents: [{ role: 'user', parts: [{ text: JSON.stringify(girdi) }] }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0.4, maxOutputTokens: 3000 }
        })
      })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) { sonHata = `${model}: ${j.error?.message || r.status}`; continue }
      const metin = (j.candidates?.[0]?.content?.parts || []).filter((p) => p.text && !p.thought).map((p) => p.text).join('')
      const y = JSON.parse(metin.replace(/^```json\s*|```\s*$/g, ''))
      const liste = (x, n) => (Array.isArray(x) ? x.map(String).filter(Boolean).slice(0, n) : [])
      return { yorum: { ozet: String(y.ozet || ''), iyi: liste(y.iyi, 3), dikkat: liste(y.dikkat, 3), oneriler: liste(y.oneriler, 4) }, model }
    } catch (e) { sonHata = `${model}: ${e.message}` }
  }
  return { yorum: null, hata: 'Yapay zekâ yorumu alınamadı — ' + sonHata }
}

/* ------------------------------- Ana akış ------------------------------- */

const para = (x, pb) => `${Math.round(x).toLocaleString('tr-TR')} ${pb === 'TRY' ? '₺' : pb || ''}`.trim()

/**
 * @param ctx { db, KOK, dun: 'YYYY-MM-DD', tokenlariOku, gonder, gecersizleriSil, kullanicilariOku }
 */
async function metaRaporuOlustur(ctx) {
  const token = String(process.env.META_TOKEN || '').trim()
  if (!token) return { atlandi: 'META_TOKEN yok' }
  const { db, KOK, dun } = ctx
  const hesap = await hesapBul(token)
  const veri = await veriCek(token, hesap, dun)
  const rapor = {
    tarih: dun,
    hesap: { ad: hesap.name, id: hesap.id, paraBirimi: hesap.currency || 'TRY' },
    ...veri
  }
  // Gerçek kâr için ürün maliyeti oranı; alınamazsa rapor yine çıkar
  rapor.siteMaliyet = ctx.siteMaliyet ? await ctx.siteMaliyet().catch((e) => { console.error('Site maliyeti hesaplanamadı:', e.message); return null }) : null
  const { yorum, model, hata } = await yorumYaz(db, KOK, rapor)
  rapor.yorum = yorum
  if (model) rapor.model = model
  if (hata) rapor.yorumHata = hata
  rapor.olusturma = Date.now()
  await db.doc(`${KOK}/meta-raporlar/${dun}`).set(rapor)

  // Bildirim: yöneticiler + "meta-rapor" yetkisi olanlar
  const [kullanicilar, kisiye] = await Promise.all([ctx.kullanicilariOku(), ctx.tokenlariOku()])
  const alicilar = kullanicilar.filter((k) => k && k.aktif !== false && (k.rol === 'Yönetici' || (k.yetkiler || []).includes('meta-rapor')))
  const pb = rapor.hesap.paraBirimi
  const d = rapor.dun
  const govde = [
    `${para(d.harcama, pb)} harcandı · ${d.satis} satış · ROAS ${String(d.roas).replace('.', ',')}`,
    yorum?.ozet ? yorum.ozet.split(/(?<=[.!?])\s/)[0] : ''
  ].filter(Boolean).join('\n')
  const gecersizler = new Set()
  let gonderilen = 0
  for (const k of alicilar) {
    gonderilen += await ctx.gonder(kisiye.get(k.id), { baslik: '📊 Dünün Meta reklam raporu', govde, tag: 'meta-rapor', link: PANEL }, gecersizler)
  }
  await ctx.gecersizleriSil(gecersizler)
  return { kaydedildi: dun, kampanya: rapor.kampanyalar.length, yorum: !!yorum, bildirim: gonderilen, alici: alicilar.map((k) => k.adSoyad) }
}

module.exports = { metaRaporuOlustur, metrik, gunKaydir }
