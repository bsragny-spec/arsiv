/* ============================================================
   Oküler Onkoloji Arşivi — Google Drive'a doğrudan bağlanan arayüz
   Veri GitHub'a gitmez; her şey kullanıcının kendi Drive'ında kalır.
   ============================================================ */
(function () {
"use strict";

/* ---------------- sabitler ---------------- */
var KOK_AD    = "HASTA KAYIT STANDART";
var KLASOR    = "application/vnd.google-apps.folder";
var API       = "https://www.googleapis.com/drive/v3";
var YUKLE_API = "https://www.googleapis.com/upload/drive/v3/files";
var KAPSAM    = "https://www.googleapis.com/auth/drive";
var PARCA     = 8 * 1024 * 1024;          /* parçalı yükleme dilimi */

var TEKNIKLER = ["UWFP","FAF","FA","OCT","ASOCT","ASP","USG","UBM","RETCAM","ICG","GONIO","EKSTERNAL","ANAMNEZ","RADYOLOJI"];
var TEKNIK_ACIK = {
  UWFP:"Ultra geniş açı fundus fotoğrafı", FAF:"Fundus otofloresans", FA:"Fundus floresein anjiyografi",
  OCT:"Optik koherens tomografi", ASOCT:"Ön segment OCT", ASP:"Ön segment fotoğrafı",
  USG:"Ultrasonografi", UBM:"Ultrason biyomikroskopi", RETCAM:"RetCam", ICG:"İndosiyanin yeşili anjiyografi",
  GONIO:"Gonyoskopi", EKSTERNAL:"Eksternal fotoğraf", ANAMNEZ:"Anamnez / belge", RADYOLOJI:"Radyoloji"
};

var AY_CID   = "arsiv-client-id";
var AY_DIZIN = "arsiv-dizin-v1";
var AY_KOK   = "arsiv-kok-id";
var AY_SENK  = "arsiv-son-senk";
var AY_SENK_GOR = "arsiv-senk-gorulen";   /* örtüşme payında zaten işlenmiş öğeler: id -> modifiedTime */

/* ---------------- küçük yardımcılar ---------------- */
var TRMAP = {"Ç":"C","ç":"C","Ğ":"G","ğ":"G","İ":"I","ı":"I","Ö":"O","ö":"O","Ş":"S","ş":"S","Ü":"U","ü":"U"};
function nrm(s){ return String(s||"").replace(/[ÇçĞğİıÖöŞşÜü]/g, function(c){ return TRMAP[c]; }).toUpperCase(); }
function trUpper(s){ try{ return String(s||"").toLocaleUpperCase("tr"); }catch(e){ return String(s||"").toUpperCase(); } }
/* Yazarken büyük harfe çevirir ama imleci bulunduğu yerde bırakır.
   (input.value'ya atama yapmak imleci sona atar; bu yüzden konum geri konuyor.) */
function buyukHarfBagla(inp, kosul){
  inp.addEventListener("input", function(){
    if(kosul && !kosul()) return;
    var bas = inp.selectionStart, son = inp.selectionEnd;
    var yeni = trUpper(inp.value);
    if(yeni === inp.value) return;
    inp.value = yeni;
    if(bas !== null){ try{ inp.setSelectionRange(bas, son); }catch(e){} }
  });
}
function esc(s){ return String(s==null?"":s).replace(/[&<>"]/g, function(c){ return {"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;"}[c]; }); }
function $(id){ return document.getElementById(id); }
/* Doku adını CSS renk belirtecine çevirir: "OKULER MELANOSIS" -> var(--d-okuler-melanosis) */
var DOKU_SLUG = { "KAPAK":"kapak","KONJONKTIVA":"konjonktiva","KOROID":"koroid","IRIS":"iris",
                  "ORBIT":"orbit","RETINA":"retina","OKULER MELANOSIS":"okuler-melanosis" };
function dokuRenk(d){ return "--d:var(--d-" + (DOKU_SLUG[nrm(d)] || "diger") + ")"; }
function gunAy(t){
  if(!/^\d{8}$/.test(t)) return t;
  return t.slice(6,8) + "." + t.slice(4,6) + "." + t.slice(0,4);
}
function boyutYaz(b){
  if(b == null) return "";
  if(b < 1024) return b + " B";
  if(b < 1048576) return (b/1024).toFixed(0) + " KB";
  return (b/1048576).toFixed(b < 10485760 ? 1 : 0).replace(".", ",") + " MB";
}
function bekle(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
function depoOku(k, v){ try{ var x = localStorage.getItem(k); return x == null ? v : JSON.parse(x); }catch(e){ return v; } }
function depoYaz(k, v){ try{ localStorage.setItem(k, JSON.stringify(v)); return true; }catch(e){ return false; } }

/* =========================================================
   1. KİMLİK — Google Identity Services
   ========================================================= */
var clientId = null, jeton = null, jetonBitis = 0, jetonIstemci = null;

function jetonGecerli(){ return jeton && Date.now() < jetonBitis - 60000; }

function jetonIste(sessiz){
  return new Promise(function(coz, red){
    if(!jetonIstemci){ red(new Error("Google bağlantısı hazır değil.")); return; }
    jetonIstemci.callback = function(yanit){
      if(yanit && yanit.access_token){
        jeton = yanit.access_token;
        jetonBitis = Date.now() + (parseInt(yanit.expires_in, 10) || 3600) * 1000;
        try{ sessionStorage.setItem("arsiv-jeton", JSON.stringify({ j: jeton, b: jetonBitis })); }catch(e){}
        coz(jeton);
      } else {
        red(new Error((yanit && (yanit.error_description || yanit.error)) || "Yetki alınamadı."));
      }
    };
    jetonIstemci.error_callback = function(h){ red(new Error((h && h.type) || "Giriş penceresi kapatıldı.")); };
    try{ jetonIstemci.requestAccessToken({ prompt: sessiz ? "" : "consent" }); }
    catch(e){ red(e); }
  });
}

function jetonSagla(){
  if(jetonGecerli()) return Promise.resolve(jeton);
  return jetonIste(true);
}

function jetonKur(){
  if(!window.google || !google.accounts || !google.accounts.oauth2) return false;
  jetonIstemci = google.accounts.oauth2.initTokenClient({
    client_id: clientId, scope: KAPSAM, callback: function(){}
  });
  return true;
}

/* =========================================================
   2. DRIVE API katmanı
   ========================================================= */
function driveHata(yanit, govde){
  var m = (govde && govde.error && govde.error.message) || ("HTTP " + yanit.status);
  var e = new Error(m); e.durum = yanit.status; return e;
}

function istek(url, secenek, tekrar){
  secenek = secenek || {};
  return jetonSagla().then(function(j){
    var bas = Object.assign({}, secenek.headers || {});
    bas["Authorization"] = "Bearer " + j;
    return fetch(url, Object.assign({}, secenek, { headers: bas }));
  }).then(function(y){
    if(y.status === 401 && !tekrar){
      jeton = null; jetonBitis = 0;
      return jetonIste(true).then(function(){ return istek(url, secenek, true); });
    }
    if((y.status === 429 || y.status >= 500) && !tekrar){
      return bekle(1500).then(function(){ return istek(url, secenek, true); });
    }
    if(!y.ok){
      return y.json().catch(function(){ return null; }).then(function(g){ throw driveHata(y, g); });
    }
    if(y.status === 204) return null;
    var tip = y.headers.get("content-type") || "";
    return tip.indexOf("json") >= 0 ? y.json() : y;
  });
}

function jsonIstek(url, yontem, govde){
  return istek(url, {
    method: yontem,
    headers: { "Content-Type": "application/json; charset=UTF-8" },
    body: JSON.stringify(govde)
  });
}

/* sayfalı liste — tüm sonuçları toplar */
function hepsiniListele(q, alanlar, ilerle){
  var cikti = [], jeton2 = null, tur = 0;
  function sonraki(){
    var u = API + "/files?q=" + encodeURIComponent(q)
          + "&fields=" + encodeURIComponent("nextPageToken,files(" + alanlar + ")")
          + "&pageSize=1000&spaces=drive&orderBy=name";
    if(jeton2) u += "&pageToken=" + encodeURIComponent(jeton2);
    return istek(u).then(function(r){
      cikti = cikti.concat(r.files || []);
      jeton2 = r.nextPageToken || null;
      tur++;
      if(ilerle) ilerle(cikti.length, tur);
      if(jeton2 && tur < 200) return sonraki();
      return cikti;
    });
  }
  return sonraki();
}

function klasorAc(ad, ustId){
  return jsonIstek(API + "/files?fields=id,name", "POST",
    { name: ad, mimeType: KLASOR, parents: ustId ? [ustId] : undefined });
}
function klasorBul(ad, ustId){
  var q = "name = '" + ad.replace(/'/g, "\\'") + "' and mimeType = '" + KLASOR + "' and trashed = false"
        + (ustId ? " and '" + ustId + "' in parents" : "");
  return istek(API + "/files?q=" + encodeURIComponent(q) + "&fields=files(id,name)&pageSize=10")
    .then(function(r){ return (r.files && r.files[0]) || null; });
}
function klasorSagla(ad, ustId){
  return klasorBul(ad, ustId).then(function(f){ return f || klasorAc(ad, ustId); });
}
function copeAt(id){ return jsonIstek(API + "/files/" + id, "PATCH", { trashed: true }); }
function yenidenAdlandir(id, ad){ return jsonIstek(API + "/files/" + id + "?fields=id,name", "PATCH", { name: ad }); }

/* ---- parçalı (resumable) yükleme: boyut sınırı yok ---- */
function dosyaYukle(dosya, ustId, ad, ilerle){
  var toplam = dosya.size;
  return jetonSagla().then(function(j){
    return fetch(YUKLE_API + "?uploadType=resumable&fields=id,name", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + j,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": dosya.type || "application/octet-stream",
        "X-Upload-Content-Length": String(toplam)
      },
      body: JSON.stringify({ name: ad || dosya.name, parents: [ustId] })
    });
  }).then(function(y){
    if(!y.ok) return y.text().then(function(t){ throw new Error("Oturum açılamadı: " + (t || y.status)); });
    var oturum = y.headers.get("location") || y.headers.get("Location");
    if(!oturum) throw new Error("Yükleme oturumu adresi alınamadı.");
    return parcaGonder(oturum, dosya, toplam, 0, ilerle, 0);
  });
}

function parcaGonder(oturum, dosya, toplam, bas, ilerle, hataSayisi){
  if(toplam === 0){
    return fetch(oturum, { method: "PUT", headers: { "Content-Range": "bytes */0" } })
      .then(function(y){ return y.json().catch(function(){ return {}; }); });
  }
  var son = Math.min(bas + PARCA, toplam);
  var dilim = dosya.slice(bas, son);
  return fetch(oturum, {
    method: "PUT",
    headers: { "Content-Range": "bytes " + bas + "-" + (son - 1) + "/" + toplam },
    body: dilim
  }).then(function(y){
    if(y.status === 308){
      var r = y.headers.get("range");
      var yeniBas = r ? (parseInt(r.split("-")[1], 10) + 1) : son;
      if(ilerle) ilerle(yeniBas, toplam);
      return parcaGonder(oturum, dosya, toplam, yeniBas, ilerle, 0);
    }
    if(y.ok){
      if(ilerle) ilerle(toplam, toplam);
      return y.json().catch(function(){ return {}; });
    }
    if((y.status === 429 || y.status >= 500) && hataSayisi < 4){
      return bekle(1200 * Math.pow(2, hataSayisi))
        .then(function(){ return durumSor(oturum, toplam); })
        .then(function(nerede){
          if(nerede === -1) return {};                    /* zaten bitmiş */
          return parcaGonder(oturum, dosya, toplam, nerede, ilerle, hataSayisi + 1);
        });
    }
    return y.text().then(function(t){ throw new Error(t || ("Yükleme hatası " + y.status)); });
  }).catch(function(err){
    /* ağ koptuysa kaldığı yerden devam et */
    if(hataSayisi < 4 && err && !err.durum){
      return bekle(1500 * Math.pow(2, hataSayisi))
        .then(function(){ return durumSor(oturum, toplam); })
        .then(function(nerede){
          if(nerede === -1) return {};
          return parcaGonder(oturum, dosya, toplam, nerede, ilerle, hataSayisi + 1);
        });
    }
    throw err;
  });
}

function durumSor(oturum, toplam){
  return fetch(oturum, { method: "PUT", headers: { "Content-Range": "bytes */" + toplam } })
    .then(function(y){
      if(y.ok) return -1;
      if(y.status === 308){
        var r = y.headers.get("range");
        return r ? (parseInt(r.split("-")[1], 10) + 1) : 0;
      }
      return 0;
    }).catch(function(){ return 0; });
}

/* =========================================================
   3. DİZİN — tüm arşiv yapısını Drive'dan kur
   ========================================================= */
var VERI = [];          /* [{d,h,t,g,v:[{t,id,k:{TEK:{id,n}}}]}] */
var DOKULAR = [], TEK_VAR = {}, DOKU_ID = {};
var kokId = null;

function dizinKaydet(){
  var ok = depoYaz(AY_DIZIN, { z: Date.now(), kok: kokId, d: DOKU_ID, p: VERI });
  if(!ok) durumYaz("Dizin tarayıcıya sığmadı — her açılışta Drive'dan okunacak.", "");
}
function dizinYukle(){
  var x = depoOku(AY_DIZIN, null);
  if(x && x.p && x.p.length){ VERI = x.p; kokId = x.kok || kokId; DOKU_ID = x.d || {}; hazirla(); return x.z; }
  return 0;
}

function hazirla(){
  DOKULAR = []; TEK_VAR = {};
  VERI.forEach(function(p){
    if(DOKULAR.indexOf(p.d) < 0) DOKULAR.push(p.d);
    p._n = nrm(p.h); p._tn = nrm(p.t || ""); p._tek = {}; p._dosya = 0;
    (p.v || []).forEach(function(v){
      for(var k in v.k){ p._tek[k] = 1; TEK_VAR[k] = 1; p._dosya += (v.k[k].n || 0); }
    });
    p.v.sort(function(a, b){ return a.t < b.t ? -1 : 1; });
  });
  DOKULAR.sort();
  VERI.sort(function(a, b){ return a._n < b._n ? -1 : (a._n > b._n ? 1 : 0); });
}

function dizinKur(ilerle){
  var tumKlasor = null;
  return kokBul().then(function(){
    ilerle("Klasörler okunuyor…");
    return hepsiniListele(
      "mimeType = '" + KLASOR + "' and trashed = false",
      "id,name,parents",
      function(n){ ilerle("Klasörler okunuyor… " + n); }
    );
  }).then(function(klasorler){
    tumKlasor = klasorler;
    var cocuk = {};
    klasorler.forEach(function(f){
      (f.parents || []).forEach(function(u){ (cocuk[u] = cocuk[u] || []).push(f); });
    });
    VERI = []; DOKU_ID = {};
    var teknikHarita = {};                       /* teknik klasör id -> {p, v, ad} */
    (cocuk[kokId] || []).forEach(function(doku){
      if(doku.name.charAt(0) === "_") return;    /* _ARAC gibi yardımcı klasörler */
      DOKU_ID[doku.id] = doku.name;
      (cocuk[doku.id] || []).forEach(function(hasta){
        var p = { d: doku.name, h: hasta.name, t: "", g: hasta.id, v: [] };
        (cocuk[hasta.id] || []).forEach(function(vz){
          var v = { t: vz.name, id: vz.id, k: {} };
          (cocuk[vz.id] || []).forEach(function(tk){
            v.k[tk.name] = { id: tk.id, n: 0 };
            teknikHarita[tk.id] = { p: p, v: v, ad: tk.name };
          });
          p.v.push(v);
        });
        VERI.push(p);
      });
    });
    hazirla();
    ilerle(VERI.length + " hasta bulundu, görüntüler sayılıyor…");
    return { teknikHarita: teknikHarita };
  }).then(function(durum){
    /* Dosyalar: tek seferde çekilir, üst klasörüne göre eşlenir. */
    var hastaHarita = {};
    VERI.forEach(function(p){ hastaHarita[p.g] = p; });
    return hepsiniListele(
      "mimeType != '" + KLASOR + "' and trashed = false",
      "id,name,parents,mimeType,size",
      function(n){ ilerle("Görüntüler sayılıyor… " + n); }
    ).then(function(dosyalar){
      dosyalar.forEach(function(f){
        var u = (f.parents || [])[0];
        if(!u) return;
        var t = durum.teknikHarita[u];
        if(t){ t.v.k[t.ad].n++; return; }
        var p = hastaHarita[u];
        if(p && f.name.indexOf("TANI - ") === 0) p.t = f.name.slice(7).replace(/\.txt$/i, "");
      });
      hazirla();
      senkZamaniYaz(new Date().toISOString().replace(/\.\d+Z$/, "Z"));
      dizinKaydet();
      return VERI.length;
    });
  });
}

function kokBul(){
  if(kokId) return Promise.resolve(kokId);
  var kayitli = depoOku(AY_KOK, null);
  if(kayitli){ kokId = kayitli; return Promise.resolve(kokId); }
  return klasorBul(KOK_AD, null).then(function(f){
    if(!f) throw new Error("Drive'da \"" + KOK_AD + "\" klasörü bulunamadı.");
    kokId = f.id; depoYaz(AY_KOK, kokId); return kokId;
  });
}

/* ---------- otomatik eşitleme ----------
   Her açılışta ve her Yenile'de iki şey yapılır:
   1) Hasta listesi denetimi: Drive'daki bütün hasta klasörleri tek sorguda
      çekilir, tarayıcıdaki listeyle karşılaştırılır. Başka cihazda açılan,
      silinen ya da adı değişen hasta, kaç tane olursa olsun yakalanır.
   2) Son bakıştan beri değişen dosya ve klasörler tek sorguda çekilir; hangi
      hastaya ait oldukları bilinen klasörlerden bulunur, yalnızca o hastalar
      yeniden okunur.
   Okunamayan hasta listeden düşmez; eski bilgisi kalır ve bir sonraki
   Yenile'de tekrar denenir. Hiçbir şey değişmemişse üç istekte biter. */
var SENK_PAYI = 5 * 60 * 1000;   /* cihaz saati Google'dan birkaç dakika sapsa da değişiklik kaçmasın */
var senkSuruyor = null, senkSesli = false;

function senkZamani(){ return depoOku(AY_SENK, null); }
function senkZamaniYaz(t){ depoYaz(AY_SENK, t); }
function zamanDamgasi(ms){ return new Date(ms).toISOString().replace(/\.\d+Z$/, "Z"); }

/* Aynı anda en fazla `es` iş yürütür. */
function sinirliParalel(liste, es, fn){
  var i = 0;
  function isci(){
    if(i >= liste.length) return Promise.resolve();
    var x = liste[i++];
    return Promise.resolve().then(function(){ return fn(x); }).then(isci, isci);
  }
  var isciler = [];
  for(var k = 0; k < Math.min(es, liste.length); k++) isciler.push(isci());
  return Promise.all(isciler);
}

/* Tek bir hastanın vizit/teknik/tanı yapısını Drive'dan yeniden okur.
   Herhangi bir adım başarısız olursa hastanın eski bilgisi olduğu gibi kalır. */
function hastaTazele(p){
  return hepsiniListele("'" + p.g + "' in parents and trashed = false", "id,name,mimeType")
    .then(function(ic){
      var tani = "";
      ic.forEach(function(f){
        if(f.mimeType !== KLASOR && f.name.indexOf("TANI - ") === 0) tani = f.name.slice(7).replace(/\.txt$/i, "");
      });
      var vk = ic.filter(function(f){ return f.mimeType === KLASOR; })
                 .sort(function(a, b){ return a.name < b.name ? -1 : 1; });
      var yeni = [], zincir = Promise.resolve();
      vk.forEach(function(v){
        zincir = zincir.then(function(){
          return hepsiniListele("'" + v.id + "' in parents and trashed = false", "id,name,mimeType")
            .then(function(ic2){
              var tk = ic2.filter(function(f){ return f.mimeType === KLASOR; });
              var sayilar = {}, alt = Promise.resolve();
              tk.forEach(function(t){
                alt = alt.then(function(){
                  return hepsiniListele("'" + t.id + "' in parents and trashed = false", "id,mimeType")
                    .then(function(ic3){
                      sayilar[t.name] = { id: t.id, n: ic3.filter(function(f){ return f.mimeType !== KLASOR; }).length };
                    });
                });
              });
              return alt.then(function(){ yeni.push({ t: v.name, id: v.id, k: sayilar }); });
            });
        });
      });
      return zincir.then(function(){ p.v = yeni; p.t = tani; delete p.o; });
    });
}

/* Kök altındaki doku klasörleri (yeni açılan ya da adı değişen doku da yakalanır). */
function dokulariOku(){
  return kokBul().then(function(rid){
    return hepsiniListele("'" + rid + "' in parents and mimeType = '" + KLASOR + "' and trashed = false", "id,name");
  }).then(function(l){
    var d = {};
    l.forEach(function(f){ if(f.name.charAt(0) !== "_") d[f.id] = f.name; });
    if(Object.keys(d).length) DOKU_ID = d;
    return DOKU_ID;
  });
}

/* Drive'daki hasta klasörlerini tarayıcıdaki listeyle karşılaştırır. */
function kadroDenetle(){
  return dokulariOku().then(function(){
    var idler = Object.keys(DOKU_ID);
    if(!idler.length) return [];
    var q = "mimeType = '" + KLASOR + "' and trashed = false and ("
          + idler.map(function(id){ return "'" + id + "' in parents"; }).join(" or ") + ")";
    return hepsiniListele(q, "id,name,parents");
  }).then(function(klasorler){
    var drive = {}, adla = {};
    klasorler.forEach(function(f){
      var u = (f.parents || []).filter(function(x){ return DOKU_ID[x]; })[0];
      if(!u) return;
      drive[f.id] = { ad: f.name, doku: DOKU_ID[u] };
      adla[DOKU_ID[u] + "|" + nrm(f.name)] = f.id;
    });
    var sonuc = { yeni: [], silinen: [], degisen: 0, toplam: Object.keys(drive).length, tamTarama: false };
    if(!sonuc.toplam) return sonuc;                 /* boş yanıtla liste asla silinmez */

    /* Önce ne silineceğini hesapla; olağandışı çoksa listeye dokunma, baştan oku. */
    var silinecek = VERI.filter(function(p){
      var g = p.g || adla[p.d + "|" + nrm(p.h)];
      return !g || !drive[g];
    });
    if(silinecek.length > Math.max(25, VERI.length * 0.1)){ sonuc.tamTarama = true; return sonuc; }

    var gorulen = {};
    for(var i = VERI.length - 1; i >= 0; i--){
      var p = VERI[i];
      if(!p.g) p.g = adla[p.d + "|" + nrm(p.h)] || "";
      var dh = p.g ? drive[p.g] : null;
      if(!dh || gorulen[p.g]){
        if(!dh) sonuc.silinen.push(p.h);
        delete acik[p.d + "|" + p.h];
        VERI.splice(i, 1);
        continue;
      }
      gorulen[p.g] = 1;
      if(dh.ad !== p.h || dh.doku !== p.d){ p.h = dh.ad; p.d = dh.doku; sonuc.degisen++; }
    }
    Object.keys(drive).forEach(function(id){
      if(gorulen[id]) return;
      var p = { d: drive[id].doku, h: drive[id].ad, t: "", g: id, v: [], o: 1 };   /* o: henüz okunmadı */
      VERI.push(p); sonuc.yeni.push(p);
    });
    return sonuc;
  });
}

function otoSenk(sessiz){
  if(!jetonGecerli() && !jeton) return Promise.resolve(0);
  if(!sessiz) senkSesli = true;            /* sessiz eşitleme sürerken Yenile'ye basılırsa sonucu göster */
  if(senkSuruyor) return senkSuruyor;
  var basla = senkZamani();
  var simdi = zamanDamgasi(Date.now());
  if(senkSesli) durumYaz("Drive ile karşılaştırılıyor…", "");

  var kadro = null, okunacak = [], tazelenen = 0, okunamayan = 0, yeniGorulen = null;
  senkSuruyor = kadroDenetle()
    .then(function(k){
      kadro = k;
      if(k.tamTarama || !basla) return [];
      return hepsiniListele("modifiedTime > '" + zamanDamgasi(Date.parse(basla) - SENK_PAYI) + "'", "id,parents,modifiedTime");
    })
    .then(function(hepsi){
      /* örtüşme payında önceki eşitlemenin zaten işlediği, o günden beri değişmemiş öğeler atlanır */
      var once = depoOku(AY_SENK_GOR, {}) || {};
      var esik = Date.parse(simdi) - SENK_PAYI;
      yeniGorulen = {};
      hepsi.forEach(function(f){ if(f.modifiedTime && Date.parse(f.modifiedTime) >= esik) yeniGorulen[f.id] = f.modifiedTime; });
      var degisenler = hepsi.filter(function(f){ return !f.modifiedTime || once[f.id] !== f.modifiedTime; });
      if(kadro.tamTarama){
        durumYaz("Liste Drive'dan çok farklı, arşiv baştan okunuyor…", "");
        return dizinKur(function(m){ durumYaz(m, ""); }).then(function(n){
          cipleriKur(); ciz(); formCiz();
          durumYaz(n + " hasta · arşiv Drive'dan baştan okundu.", "iyi");
          return "bitti";
        });
      }

      /* Bilinen klasör → hasta haritası (yeni eklenen hastalar dahil). */
      var hasta = {}, alt = {};
      VERI.forEach(function(p){
        if(p.g) hasta[p.g] = p;
        (p.v || []).forEach(function(v){
          if(v.id) alt[v.id] = p;
          for(var k in v.k){ if(v.k[k].id) alt[v.k[k].id] = p; }
        });
      });
      /* Değişen öğeden yukarı doğru yürü: bilinen bir klasöre varırsa o hastanındır.
         Yeni açılan vizit/teknik klasörleri de değişenler arasında olduğundan
         zincir ağa hiç sormadan kurulur; arşiv dışındaki dosyalar sessizce atlanır. */
      var ust = {};
      hepsi.forEach(function(f){ ust[f.id] = (f.parents || [])[0] || null; });
      function sahibi(id){
        for(var adim = 0, x = id; adim < 6 && x; adim++){
          if(hasta[x]) return hasta[x];
          if(alt[x]) return alt[x];
          if(!(x in ust)) return null;
          x = ust[x];
        }
        return null;
      }
      VERI.forEach(function(p){ if(p.o) okunacak.push(p); });   /* hiç okunamamış hastalar */
      degisenler.forEach(function(f){
        var p = sahibi(f.id);
        if(p && okunacak.indexOf(p) < 0) okunacak.push(p);
      });
      if(!okunacak.length) return "";
      if(okunacak.length > 2 || senkSesli) durumYaz("Drive'dan okunuyor… 0/" + okunacak.length, "");
      return sinirliParalel(okunacak, 4, function(p){
        return hastaTazele(p).then(function(){ tazelenen++; }, function(){ okunamayan++; })
          .then(function(){
            if(okunacak.length > 2 || senkSesli)
              durumYaz("Drive'dan okunuyor… " + (tazelenen + okunamayan) + "/" + okunacak.length, "");
          });
      }).then(function(){ return ""; });
    })
    .then(function(r){
      if(r === "bitti") return VERI.length;
      var degisti = kadro.yeni.length || kadro.silinen.length || kadro.degisen || tazelenen;
      if(degisti){ hazirla(); dizinKaydet(); cipleriKur(); ciz(); formCiz(); }
      if(!okunamayan){                        /* okunamayan varsa zaman ilerlemez: sonraki Yenile tekrar dener */
        senkZamaniYaz(simdi);
        if(yeniGorulen) depoYaz(AY_SENK_GOR, yeniGorulen);
      }

      var yeniOkunan = kadro.yeni.filter(function(p){ return !p.o; }).length;
      var parca = [];
      if(kadro.yeni.length) parca.push(kadro.yeni.length + " yeni hasta eklendi");
      if(kadro.silinen.length) parca.push(kadro.silinen.length + " hasta Drive'da yok, listeden çıktı");
      var guncellenen = tazelenen - yeniOkunan;
      if(guncellenen > 0) parca.push(guncellenen + " hastanın kaydı güncellendi");
      if(okunamayan) parca.push(okunamayan + " hasta okunamadı, Yenile'ye tekrar bas");
      if(parca.length){
        durumYaz(parca.join(" · ") + " · toplam " + VERI.length + " hasta.", okunamayan ? "kotu" : "iyi");
      } else if(senkSesli){
        durumYaz("Drive ile karşılaştırıldı: " + VERI.length + " hasta, hepsi güncel.", "iyi");
      }
      return tazelenen;
    })
    .catch(function(err){
      /* liste denetimi yapıldıysa onu kaybetme; okunmamış hastalar sonraki eşitlemede okunur */
      if(kadro && (kadro.yeni.length || kadro.silinen.length || kadro.degisen)){
        hazirla(); dizinKaydet(); cipleriKur(); ciz(); formCiz();
      }
      if(senkSesli) durumYaz("Eşitleme yapılamadı: " + err.message, "kotu");
      return 0;
    })
    .then(function(x){ senkSuruyor = null; senkSesli = false; return x; });
  return senkSuruyor;
}

/* =========================================================
   4. ARAMA VE LİSTE
   ========================================================= */
var qEl, sonucEl, sayimEl, acik = {};
var fDoku = null, fTek = null, fTani = null;

function eslesenler(){
  var ham = qEl.value.trim(), a = nrm(ham).split(/\s+/).filter(Boolean);
  return VERI.filter(function(p){
    if(fDoku && p.d !== fDoku) return false;
    if(fTek && !p._tek[fTek]) return false;
    if(fTani === "var" && !p.t) return false;
    if(fTani === "yok" && p.t) return false;
    if(!a.length) return true;
    return a.every(function(k){
      if(p._n.indexOf(k) >= 0) return true;
      if(p._tn.indexOf(k) >= 0) return true;
      if(nrm(p.d).indexOf(k) >= 0) return true;
      if(p._tek[k]) return true;
      for(var i = 0; i < p.v.length; i++){
        if(p.v[i].t.indexOf(k) >= 0) return true;
        for(var t in p.v[i].k){ if(nrm(t).indexOf(k) >= 0) return true; }
      }
      return false;
    });
  });
}

function vizitHTML(p, v){
  var t = Object.keys(v.k).sort();
  return '<div class="vizit" data-vt="' + esc(v.t) + '">'
    + '<div class="vbas"><div class="vtarih sayi">' + esc(gunAy(v.t)) + '</div>'
    +   '<button class="x" type="button" data-silvizit="' + esc(v.t) + '" title="Bu viziti sil">✕</button></div>'
    + '<div class="teknikler">' + (t.length ? t.map(function(k){
        return '<button class="teknik" type="button" aria-expanded="false" data-galeri="' + esc(k) + '" data-vt="' + esc(v.t) + '"'
          + ' title="' + esc(TEKNIK_ACIK[k] || k) + ' — görüntüleri aç"><b>' + esc(k) + '</b>'
          + '<i class="sayi">' + (v.k[k].n || 0) + '</i>'
          + '<span class="x" data-silteknik="' + esc(k) + '" data-vt="' + esc(v.t) + '" title="Klasörü sil">✕</span>'
          + '</button>';
      }).join("") : '<span class="not">teknik klasörü yok</span>')
    + '</div><div data-galerikutu></div></div>';
}

function ciftleriBul(){
  var g = {};
  VERI.forEach(function(p){ var k = p.d + "|" + nrm(p.h); (g[k] = g[k] || []).push(p); });
  return g;
}
function ciz(){
  var liste = eslesenler();
  var ciftler = ciftleriBul();
  sayimEl.innerHTML = liste.length === VERI.length
    ? '<b class="sayi">' + VERI.length + '</b> hastanın tamamı listeleniyor'
    : '<b class="sayi">' + liste.length + '</b> hasta bulundu';
  if(!liste.length){
    sonucEl.innerHTML = '<div class="serit">Eşleşen hasta yok. Adın yazılışını ya da filtreleri değiştirmeyi dene.</div>';
    return;
  }
  sonucEl.innerHTML = liste.slice(0, 400).map(function(p){
    var id = p.d + "|" + p.h, ac = !!acik[id];
    return '<article class="kart' + (ac ? ' acik' : '') + '" data-id="' + esc(id) + '" style="' + dokuRenk(p.d) + '">'
      + '<button class="kbas" type="button" aria-expanded="' + ac + '">'
      +   '<span><span class="kad">' + esc(p.h) + '</span>'
      +     '<span class="kmeta"><span class="doku-rozet">' + esc(p.d) + '</span>'
      +       '<span class="sayi">' + p.v.length + ' vizit</span><span class="ayrac">·</span>'
      +       '<span class="sayi">' + p._dosya + ' görüntü</span>'
      +       (p.t ? '<span class="tani-rozet">' + esc(p.t) + '</span>'
                   : '<span class="tani-yok">tanı girilmemiş</span>')
      +       ((ciftler[p.d + "|" + nrm(p.h)] || []).length > 1 ? '<span class="tani-yok" style="color:var(--uyari)">2 klasörde</span>' : '')
      +     '</span></span>'
      +   '<span class="knum sayi">' + (p.v.length ? gunAy(p.v[p.v.length - 1].t) : "—") + '</span>'
      + '</button>'
      + (ac ? '<div class="kgovde">'
              + ((ciftler[p.d + "|" + nrm(p.h)] || []).length > 1
                  ? '<div class="serit uyari" style="margin-bottom:12px;display:flex;gap:10px;align-items:center;flex-wrap:wrap">'
                    + '<span>Bu hasta arşivde ' + ciftler[p.d + "|" + nrm(p.h)].length + ' ayrı klasörde: '
                    + ciftler[p.d + "|" + nrm(p.h)].map(function(x){ return "<b>" + esc(x.h) + "</b>"; }).join(", ") + '.</span>'
                    + '<button class="dg dg-mini" data-birlestir="1">Tek klasörde birleştir</button></div>'
                  : '')
              + '<div class="tl">'
              + p.v.map(function(v){ return vizitHTML(p, v); }).join("")
              + '</div><div class="eylemler">'
              + '<a class="dg dg-ana" href="https://drive.google.com/drive/folders/' + esc(p.g) + '" target="_blank" rel="noopener">Drive’da aç →</a>'
              + '<button class="dg" data-vizitekle="1">Vizit ekle</button>'
              + (p.v.length >= 2 ? '<button class="dg" data-karsilastir="1">Karşılaştır</button>' : '')
              + '<button class="dg" data-taniduzenle="1">' + (p.t ? "Tanıyı değiştir" : "Tanı ekle") + '</button>'
              + '<button class="dg" data-adduzenle="1">Adı değiştir</button>'
              + '<button class="x" data-silhasta="1" title="Hastanın tamamını sil" style="margin-left:auto">✕</button>'
              + '</div><div class="durum" data-kdurum></div></div>'
            : "")
      + '</article>';
  }).join("") + (liste.length > 400 ? '<p class="not" style="margin:12px 2px 0">İlk 400 hasta gösteriliyor — aramayı daraltın.</p>' : "");
}

function hastaBul(doku, ad){
  for(var i = 0; i < VERI.length; i++){ if(VERI[i].d === doku && nrm(VERI[i].h) === nrm(ad)) return VERI[i]; }
  return null;
}
function kartHastasi(el){
  var k = el.closest(".kart"); if(!k) return null;
  var id = k.dataset.id;
  for(var i = 0; i < VERI.length; i++){ if(VERI[i].d + "|" + VERI[i].h === id) return VERI[i]; }
  return null;
}
function kartDurum(el, metin, sinif){
  var k = el.closest(".kart"); if(!k) return;
  var d = k.querySelector("[data-kdurum]"); if(!d) return;
  d.className = "durum" + (sinif ? " " + sinif : ""); d.textContent = metin;
}
function durumYaz(metin, sinif){
  var d = $("genel"); if(!d) return;
  d.className = "durum" + (sinif ? " " + sinif : ""); d.textContent = metin;
  clearTimeout(durumYaz._z);
  if(metin) durumYaz._z = setTimeout(function(){ d.textContent = ""; d.className = "durum"; }, 7000);
}

/* ---------------- filtre çipleri ---------------- */
function cipleriKur(){
  function doldur(kap, degerler, secili, sec){
    var eski = kap.querySelectorAll(".cip");
    Array.prototype.forEach.call(eski, function(x){ x.remove(); });
    degerler.forEach(function(d){
      var b = document.createElement("button");
      b.className = "cip"; b.type = "button";
      b.textContent = d.ad;
      b.setAttribute("aria-pressed", String(secili === d.v));
      b.addEventListener("click", function(){ sec(secili === d.v ? null : d.v); });
      kap.appendChild(b);
    });
  }
  doldur($("fdoku"), DOKULAR.map(function(d){ return { ad: d, v: d }; }), fDoku,
    function(v){ fDoku = v; cipleriKur(); ciz(); });
  doldur($("ftek"), Object.keys(TEK_VAR).sort().map(function(t){ return { ad: t, v: t }; }), fTek,
    function(v){ fTek = v; cipleriKur(); ciz(); });
  doldur($("ftani"), [{ ad: "Tanısı olanlar", v: "var" }, { ad: "Tanısı olmayanlar", v: "yok" }], fTani,
    function(v){ fTani = v; cipleriKur(); ciz(); });
  var n = taniOnerileri().reduce(function(a, g){ return a + (g.supheli ? 0 : g.hastalar.length); }, 0);
  var sc = document.createElement("button");
  sc.className = "cip std-cip"; sc.type = "button";
  sc.textContent = n ? "Standartlaştır · " + n : "Tanı standardı";
  if(!n) sc.className = "cip";
  sc.addEventListener("click", standartPaneliAc);
  $("ftani").appendChild(sc);
  taniListesiGuncelle();
}

/* =========================================================
   5. GALERİ — küçük resim ve büyütme
   ========================================================= */
var galeriOnbellek = {};

function galeriAc(dugme, p, vt, tek){
  var vizitEl = dugme.closest(".vizit");
  var kutu = vizitEl.querySelector("[data-galerikutu]");
  var anahtar = p.g + "|" + vt + "|" + tek;
  if(kutu.dataset.acik === anahtar){ kutu.innerHTML = ""; kutu.dataset.acik = ""; dugme.setAttribute("aria-expanded","false"); return; }
  kutu.dataset.acik = anahtar;
  dugme.setAttribute("aria-expanded","true");
  kutu.innerHTML = '<p class="not" style="margin:10px 0 0">' + esc(tek) + ' açılıyor…</p>';

  var v = null;
  for(var i = 0; i < p.v.length; i++){ if(p.v[i].t === vt){ v = p.v[i]; break; } }
  if(!v || !v.k[tek]){ kutu.innerHTML = '<p class="not">Klasör bulunamadı.</p>'; return; }
  var tid = v.k[tek].id;

  var hazir = galeriOnbellek[anahtar]
    ? Promise.resolve(galeriOnbellek[anahtar])
    : hepsiniListele("'" + tid + "' in parents and trashed = false",
        "id,name,mimeType,size,thumbnailLink,webViewLink")
        .then(function(d){ galeriOnbellek[anahtar] = d; return d; });

  hazir.then(function(dosyalar){
    if(kutu.dataset.acik !== anahtar) return;
    v.k[tek].n = dosyalar.length;
    if(!dosyalar.length){ kutu.innerHTML = '<p class="not" style="margin:10px 0 0">Bu klasör boş.</p>'; return; }
    kutu.innerHTML = '<div class="galeri">' + dosyalar.map(function(f, i){
      var kucuk = f.thumbnailLink ? f.thumbnailLink.replace(/=s\d+$/, "=s400") : "";
      return '<button class="kucuk" type="button" data-ac="' + i + '">'
        + (kucuk
            ? '<img loading="lazy" src="' + esc(kucuk) + '" alt="' + esc(f.name) + '" referrerpolicy="no-referrer">'
            : '<span class="yok">' + esc(f.name) + '</span>')
        + '<span class="ad">' + esc(f.name) + '</span></button>';
    }).join("") + '</div>'
    + '<div class="galeri-alt"><span class="not sayi">' + dosyalar.length + " dosya · "
    + boyutYaz(dosyalar.reduce(function(a, f){ return a + (parseInt(f.size, 10) || 0); }, 0)) + "</span></div>";

    kutu.querySelectorAll("[data-ac]").forEach(function(b){
      b.addEventListener("click", function(){ buyutecAc(dosyalar, parseInt(b.dataset.ac, 10), tek + " · " + gunAy(vt)); });
    });
  }).catch(function(err){
    if(kutu.dataset.acik === anahtar) kutu.innerHTML = '<p class="durum kotu" style="margin:10px 0 0">' + esc(err.message) + '</p>';
  });
}

var buyutecDurum = null;
function buyutecAc(dosyalar, i, baslik){
  buyutecKapat();
  var kap = document.createElement("div");
  kap.className = "buyutec";
  kap.innerHTML =
      '<div class="ust"><span class="baslik" data-bas></span><span class="sag">'
    +   '<a class="dg dg-mini" data-drive target="_blank" rel="noopener">Drive’da aç</a>'
    +   '<button class="dg dg-mini" data-kapat>Kapat ✕</button></span></div>'
    + '<button class="gez sol" data-gez="-1">‹</button>'
    + '<img data-gorsel alt="">'
    + '<button class="gez sag" data-gez="1">›</button>';
  document.body.appendChild(kap);
  buyutecDurum = { kap: kap, dosyalar: dosyalar, i: i, baslik: baslik };

  kap.querySelector("[data-kapat]").addEventListener("click", buyutecKapat);
  kap.addEventListener("click", function(e){ if(e.target === kap) buyutecKapat(); });
  kap.querySelectorAll("[data-gez]").forEach(function(b){
    b.addEventListener("click", function(){ buyutecGez(parseInt(b.dataset.gez, 10)); });
  });
  document.addEventListener("keydown", buyutecTus);
  buyutecCiz();
}
function buyutecCiz(){
  if(!buyutecDurum) return;
  var f = buyutecDurum.dosyalar[buyutecDurum.i];
  var kap = buyutecDurum.kap;
  kap.querySelector("[data-bas]").textContent =
    buyutecDurum.baslik + "  ·  " + (buyutecDurum.i + 1) + "/" + buyutecDurum.dosyalar.length + "  ·  " + f.name;
  kap.querySelector("[data-drive]").href = f.webViewLink || ("https://drive.google.com/file/d/" + f.id + "/view");
  var img = kap.querySelector("[data-gorsel]");
  img.alt = f.name;
  img.src = f.thumbnailLink ? f.thumbnailLink.replace(/=s\d+$/, "=s1600") : "";
  img.onerror = function(){
    /* küçük resim yoksa dosyayı doğrudan indir */
    istek(API + "/files/" + f.id + "?alt=media").then(function(y){
      if(y && y.blob) return y.blob().then(function(b){ img.onerror = null; img.src = URL.createObjectURL(b); });
    }).catch(function(){});
  };
}
function buyutecGez(y){
  if(!buyutecDurum) return;
  var n = buyutecDurum.dosyalar.length;
  buyutecDurum.i = (buyutecDurum.i + y + n) % n;
  buyutecCiz();
}
function buyutecTus(e){
  if(e.key === "Escape") buyutecKapat();
  else if(e.key === "ArrowLeft") buyutecGez(-1);
  else if(e.key === "ArrowRight") buyutecGez(1);
}
function buyutecKapat(){
  if(!buyutecDurum) return;
  document.removeEventListener("keydown", buyutecTus);
  buyutecDurum.kap.remove();
  buyutecDurum = null;
}

/* =========================================================
   6. SİLME
   ========================================================= */
function onayIste(dugme, mesaj, eylem, evetYazi, suruyorYazi){
  if(dugme.dataset.onay) return;
  var yer = document.createElement("span");
  yer.className = "onay";
  yer.innerHTML = esc(mesaj) + ' <button type="button" class="evet">' + esc(evetYazi || "Sil") + '</button><button type="button" class="hayir">Vazgeç</button>';
  dugme.style.display = "none"; dugme.dataset.onay = "1";
  dugme.parentNode.insertBefore(yer, dugme.nextSibling);
  function kapat(){ if(yer.parentNode) yer.remove(); dugme.style.display = ""; delete dugme.dataset.onay; }
  yer.querySelector(".hayir").addEventListener("click", function(e){ e.stopPropagation(); kapat(); });
  yer.querySelector(".evet").addEventListener("click", function(e){
    e.stopPropagation();
    yer.textContent = suruyorYazi || "Siliniyor…";
    eylem().then(function(m){ durumYaz(m || "Drive çöp kutusuna taşındı.", "iyi"); })
           .catch(function(err){ yer.textContent = err.message; setTimeout(kapat, 5000); });
  });
}

function silHasta(p){
  return copeAt(p.g).then(function(){
    var i = VERI.indexOf(p); if(i >= 0) VERI.splice(i, 1);
    delete acik[p.d + "|" + p.h];
    hazirla(); dizinKaydet(); cipleriKur(); ciz();
    return p.h + " çöp kutusuna taşındı.";
  });
}
function silVizit(p, vt){
  var v = null;
  for(var i = 0; i < p.v.length; i++){ if(p.v[i].t === vt){ v = p.v[i]; break; } }
  if(!v) return Promise.reject(new Error("Vizit bulunamadı."));
  return copeAt(v.id).then(function(){
    p.v = p.v.filter(function(x){ return x.t !== vt; });
    if(!p.v.length){
      var i2 = VERI.indexOf(p); if(i2 >= 0) VERI.splice(i2, 1);
      return copeAt(p.g).catch(function(){}).then(function(){ return "vizit ve boş hasta klasörü silindi."; });
    }
    return gunAy(vt) + " viziti çöp kutusuna taşındı.";
  }).then(function(m){ hazirla(); dizinKaydet(); cipleriKur(); ciz(); return m; });
}
function silTeknik(p, vt, tek){
  var v = null;
  for(var i = 0; i < p.v.length; i++){ if(p.v[i].t === vt){ v = p.v[i]; break; } }
  if(!v || !v.k[tek]) return Promise.reject(new Error("Klasör bulunamadı."));
  return copeAt(v.k[tek].id).then(function(){
    delete v.k[tek];
    hazirla(); dizinKaydet(); cipleriKur(); ciz();
    return tek + " klasörü çöp kutusuna taşındı.";
  });
}

/* ---------- aynı hastanın iki klasörünü birleştirme ----------
   Görüntüler tek klasöre taşınır; aynı tarihli vizitler ve aynı teknik klasörleri iç içe
   birleşir. Aynı ad ve boyutta olan dosya zaten vardır, kopyası çöpe gider. Boşalan
   klasörler ve eski TANI dosyası çöp kutusuna taşınır; hiçbir şey kalıcı silinmez. */
function hedefSec(grup){
  return grup.slice().sort(function(a, b){
    if(b.v.length !== a.v.length) return b.v.length - a.v.length;        /* çok vizitli olan kalır */
    return (/[ÇĞİÖŞÜ]/.test(b.h) ? 1 : 0) - (/[ÇĞİÖŞÜ]/.test(a.h) ? 1 : 0); /* eşitse Türkçe yazılmış ad */
  })[0];
}
function klasorIcerigi(id){
  return hepsiniListele("'" + id + "' in parents and trashed = false", "id,name,mimeType,size,modifiedTime");
}
function dosyaTasi(id, eskiUst, yeniUst){
  return istek(API + "/files/" + id + "?addParents=" + encodeURIComponent(yeniUst)
             + "&removeParents=" + encodeURIComponent(eskiUst) + "&fields=id,parents", {
    method: "PATCH", headers: { "Content-Type": "application/json; charset=UTF-8" }, body: "{}" });
}
function klasorleriBirlestir(kaynakId, hedefId, derinlik){
  return Promise.all([klasorIcerigi(kaynakId), klasorIcerigi(hedefId)]).then(function(r){
    var hedefte = {};
    r[1].forEach(function(f){ (hedefte[f.name] = hedefte[f.name] || []).push(f); });
    var zincir = Promise.resolve();
    r[0].forEach(function(f){
      zincir = zincir.then(function(){
        var ayni = hedefte[f.name] || [];
        var klasor = ayni.filter(function(x){ return x.mimeType === KLASOR; })[0];
        if(f.mimeType === KLASOR && klasor && derinlik < 3){
          return klasorleriBirlestir(f.id, klasor.id, derinlik + 1).then(function(){ return copeAt(f.id); });
        }
        var kopya = f.mimeType !== KLASOR && f.name.indexOf("TANI - ") !== 0
                    && ayni.some(function(x){ return x.mimeType !== KLASOR && x.size === f.size; });
        return kopya ? copeAt(f.id) : dosyaTasi(f.id, kaynakId, hedefId);
      });
    });
    return zincir;
  });
}
function hastalariBirlestir(p){
  var grup = ciftleriBul()[p.d + "|" + nrm(p.h)] || [];
  if(grup.length < 2) return Promise.reject(new Error("Birleştirilecek ikinci klasör bulunamadı."));
  var hedef = hedefSec(grup), kaynaklar = grup.filter(function(x){ return x !== hedef; });
  var zincir = Promise.resolve();
  kaynaklar.forEach(function(k){
    zincir = zincir.then(function(){ return klasorleriBirlestir(k.g, hedef.g, 1); })
                   .then(function(){ return copeAt(k.g); });
  });
  return zincir.then(function(){
    /* birden çok TANI dosyası kaldıysa en yenisi kalır */
    return klasorIcerigi(hedef.g).then(function(l){
      var tanilar = l.filter(function(f){ return f.mimeType !== KLASOR && f.name.indexOf("TANI - ") === 0; })
                     .sort(function(a, b){ return a.modifiedTime < b.modifiedTime ? 1 : -1; });
      return Promise.all(tanilar.slice(1).map(function(f){ return copeAt(f.id).catch(function(){}); }));
    });
  }).then(function(){ return hastaTazele(hedef); }).then(function(){
    kaynaklar.forEach(function(k){
      var i = VERI.indexOf(k); if(i >= 0) VERI.splice(i, 1);
      delete acik[k.d + "|" + k.h];
    });
    acik[hedef.d + "|" + hedef.h] = true;
    hazirla(); dizinKaydet(); cipleriKur(); ciz();
    return kaynaklar.map(function(k){ return k.h; }).join(", ") + " klasörü " + hedef.h
         + " ile birleştirildi; boşalan klasör çöp kutusunda.";
  });
}

/* =========================================================
   7. DÜZENLEME — tanı ve ad
   ========================================================= */
function taniDuzenle(dugme, p){
  var kart = dugme.closest(".kart");
  if(kart.querySelector("[data-taniform]")){ kart.querySelector("[data-taniform]").remove(); return; }
  var kutu = document.createElement("div");
  kutu.setAttribute("data-taniform", "1");
  kutu.style.cssText = "margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;align-items:center";
  kutu.innerHTML = '<input type="text" list="tanilistesi" style="flex:1;min-width:200px" value="' + esc(p.t || "") + '" placeholder="ör. UVEA MELANOM">'
    + '<button class="dg dg-ana dg-mini" data-kaydet>Kaydet</button>'
    + '<span class="not" data-taniyeni style="flex-basis:100%"></span>';
  dugme.closest(".eylemler").after(kutu);
  var inp = kutu.querySelector("input"), onizleme = kutu.querySelector("[data-taniyeni]");
  buyukHarfBagla(inp);
  inp.addEventListener("input", function(){
    var ham = inp.value.trim(), std = taniStandart(ham);
    onizleme.textContent = ham && std !== ham ? "Kaydedilecek: " + std : "";
  });
  inp.focus();
  kutu.querySelector("[data-kaydet]").addEventListener("click", function(){
    var metin = taniStandart(inp.value.trim());
    kartDurum(dugme, "Kaydediliyor…", "");
    taniYazHasta(p, metin)
      .then(function(){
        hazirla(); dizinKaydet(); cipleriKur(); ciz();
        durumYaz(metin ? "Tanı kaydedildi." : "Tanı silindi.", "iyi");
      })
      .catch(function(err){ kartDurum(dugme, err.message, "kotu"); });
  });
}

function adDuzenle(dugme, p){
  var kart = dugme.closest(".kart");
  if(kart.querySelector("[data-adform]")){ kart.querySelector("[data-adform]").remove(); return; }
  var kutu = document.createElement("div");
  kutu.setAttribute("data-adform", "1");
  kutu.style.cssText = "margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;align-items:center";
  kutu.innerHTML = '<input type="text" style="flex:1;min-width:200px" value="' + esc(p.h) + '">'
    + '<button class="dg dg-ana dg-mini" data-kaydet>Adı değiştir</button>';
  dugme.closest(".eylemler").after(kutu);
  var inp = kutu.querySelector("input");
  buyukHarfBagla(inp);
  kutu.querySelector("[data-kaydet]").addEventListener("click", function(){
    var yeni = inp.value.trim();
    if(yeni.length < 3 || yeni === p.h){ kartDurum(dugme, "Yeni bir ad yaz.", ""); return; }
    kartDurum(dugme, "Değiştiriliyor…", "");
    yenidenAdlandir(p.g, yeni).then(function(){
      p.h = yeni; hazirla(); dizinKaydet(); ciz();
      durumYaz("Klasör adı değiştirildi.", "iyi");
    }).catch(function(err){ kartDurum(dugme, err.message, "kotu"); });
  });
}

function dosyaAdiTemiz(s){ return String(s).replace(/[\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim().slice(0, 100); }

function metinDosyasi(ad, icerik, ustId){
  var sinir = "----arsiv" + Date.now();
  var govde =
      "--" + sinir + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n"
    + JSON.stringify({ name: ad, parents: [ustId], mimeType: "text/plain" }) + "\r\n"
    + "--" + sinir + "\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n"
    + icerik + "\r\n--" + sinir + "--";
  return istek(YUKLE_API + "?uploadType=multipart&fields=id", {
    method: "POST",
    headers: { "Content-Type": 'multipart/related; boundary="' + sinir + '"' },
    body: govde
  });
}

/* =========================================================
   8. YENİ KAYIT
   ========================================================= */
var yeniDoku = null, yeniTek = {}, secilenDosyalar = [], kilitliHasta = null, durduruldu = false;
var hedefTeknik = null;   /* hangi teknik kutusundan dosya seçiliyor */

function tarihKodu(){
  var v = $("ntarih").value;
  if(!v) return "";
  return v.replace(/-/g, "");
}
function seciliTeknikler(){ return Object.keys(yeniTek).filter(function(k){ return yeniTek[k]; }); }

function formCiz(){
  var kd = $("ndoku"), kt = $("ntek");
  Array.prototype.forEach.call(kd.querySelectorAll(".cip"), function(x){ x.remove(); });
  Array.prototype.forEach.call(kt.querySelectorAll(".cip"), function(x){ x.remove(); });
  var dokular = DOKULAR.slice();
  dokular.forEach(function(d){
    var b = document.createElement("button");
    b.className = "cip"; b.type = "button"; b.textContent = d;
    b.setAttribute("aria-pressed", String(yeniDoku === d));
    b.disabled = !!kilitliHasta;
    b.addEventListener("click", function(){ yeniDoku = (yeniDoku === d ? null : d); formCiz(); yolCiz(); });
    kd.appendChild(b);
  });
  TEKNIKLER.forEach(function(t){
    var b = document.createElement("button");
    b.className = "cip"; b.type = "button"; b.textContent = t;
    b.title = TEKNIK_ACIK[t] || t;
    b.setAttribute("aria-pressed", String(!!yeniTek[t]));
    b.addEventListener("click", function(){ yeniTek[t] = !yeniTek[t]; formCiz(); dosyaSatirlariCiz(); yolCiz(); });
    kt.appendChild(b);
  });
  dosyaSatirlariCiz();
  yolCiz();
}

function dosyaBolumuCiz(){
  var kap = $("dosyabolum");
  var tekler = seciliTeknikler();

  if(!tekler.length){
    kap.innerHTML = '<div class="serit uyari">'
      + (secilenDosyalar.length
          ? '<b>' + secilenDosyalar.length + ' dosya seçili.</b> Nereye yükleneceğini belirlemek için '
          : 'Görüntü ekleyebilmek için ')
      + 'yukarıdan <b>en az bir teknik klasörü</b> seç (UWFP, OCT, ASP…). '
      + 'Seçtiğin her klasör burada ayrı bir kutu olarak görünecek; görüntüleri doğrudan o kutuya sürükleyeceksin.</div>';
    return;
  }

  /* Geçersiz tekniğe atanmış dosyaları ilk tekniğe çek */
  secilenDosyalar.forEach(function(x){ if(tekler.indexOf(x.t) < 0) x.t = tekler[0]; });

  kap.innerHTML = tekler.map(function(t){
    var kendi = secilenDosyalar.filter(function(x){ return x.t === t; });
    var bayt = kendi.reduce(function(a, x){ return a + x.f.size; }, 0);
    return '<div class="tkutu" data-tkutu="' + esc(t) + '">'
      + '<div class="tkutu-bas"><span class="ad">' + esc(t) + '</span>'
      +   '<span class="acik">' + esc(TEKNIK_ACIK[t] || "") + '</span>'
      +   '<span class="adet sayi">' + (kendi.length ? kendi.length + " dosya · " + boyutYaz(bayt) : "boş") + '</span>'
      + '</div>'
      + '<div class="tbirak" data-tbirak="' + esc(t) + '">'
      +   'Görüntüleri buraya sürükle ya da <b>seçmek için tıkla</b>'
      + '</div>'
      + (kendi.length ? '<div class="tliste">' + kendi.map(function(x){
            var i = secilenDosyalar.indexOf(x);
            return '<div class="sdosya"><span class="ad">' + esc(x.f.name) + '</span>'
              + '<span class="bo sayi">' + boyutYaz(x.f.size) + '</span>'
              + (tekler.length > 1
                  ? '<select data-tek="' + i + '" title="Başka klasöre taşı">'
                    + tekler.map(function(o){
                        return '<option value="' + esc(o) + '"' + (x.t === o ? " selected" : "") + '>' + esc(o) + '</option>';
                      }).join("") + '</select>'
                  : '')
              + '<button class="x" data-cikar="' + i + '" title="Listeden çıkar">✕</button></div>';
          }).join("") + '</div>' : "")
      + '</div>';
  }).join("");

  kap.querySelectorAll("[data-tek]").forEach(function(sec){
    sec.addEventListener("change", function(){
      secilenDosyalar[parseInt(sec.dataset.tek, 10)].t = sec.value;
      dosyaBolumuCiz(); yolCiz();
    });
  });
  kap.querySelectorAll("[data-cikar]").forEach(function(b){
    b.addEventListener("click", function(){
      secilenDosyalar.splice(parseInt(b.dataset.cikar, 10), 1);
      dosyaBolumuCiz(); yolCiz();
    });
  });
  kap.querySelectorAll("[data-tbirak]").forEach(function(alan){
    var kutu = alan.closest(".tkutu");
    var t = alan.dataset.tbirak;
    alan.addEventListener("click", function(){ hedefTeknik = t; $("ndosya").click(); });
    ["dragenter", "dragover"].forEach(function(o){
      kutu.addEventListener(o, function(e){ e.preventDefault(); kutu.classList.add("uzerinde"); });
    });
    ["dragleave", "drop"].forEach(function(o){
      kutu.addEventListener(o, function(e){ e.preventDefault(); kutu.classList.remove("uzerinde"); });
    });
    kutu.addEventListener("drop", function(e){
      if(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length)
        dosyaEkle(e.dataTransfer.files, t);
    });
  });
}
/* eski ad — çağrı yerleri bozulmasın */
function dosyaSatirlariCiz(){ dosyaBolumuCiz(); }

function dosyaEkle(dosyalar, teknik){
  var tekler = seciliTeknikler();
  var t = (teknik && tekler.indexOf(teknik) >= 0) ? teknik : (tekler[0] || "");
  Array.prototype.forEach.call(dosyalar, function(f){
    secilenDosyalar.push({ f: f, t: t });
  });
  dosyaBolumuCiz(); yolCiz();
}

function yolCiz(){
  var ad = $("nad").value.trim(), tk = tarihKodu(), tekler = seciliTeknikler();
  var eksikler = [];
  if(!yeniDoku) eksikler.push("doku");
  if(ad.length < 3) eksikler.push("hasta adı");
  if(!tk) eksikler.push("vizit tarihi");
  if(!tekler.length) eksikler.push("en az bir teknik" + (secilenDosyalar.length ? " (seçtiğin dosyalar bunun altına yüklenecek)" : ""));
  var e = $("eksik");
  if(eksikler.length){
    e.hidden = false;
    e.textContent = "Eksik: " + eksikler.join(", ") + ".";
  } else { e.hidden = true; }
  $("olustur").disabled = eksikler.length > 0;
  $("yolonizleme").innerHTML = "Oluşacak yol: <b>" + esc(KOK_AD) + " / " + esc(yeniDoku || "DOKU")
    + " / " + esc(ad || "AD SOYAD") + " / " + esc(tk || "YYYYAAGG") + " / "
    + esc(tekler.length ? tekler.join(", ") : "TEKNİK") + "</b>";

  var ip = $("adipucu");
  if(kilitliHasta){ ip.textContent = ""; }
  else if(ad.length >= 3 && yeniDoku){
    var p = hastaBul(yeniDoku, ad);
    ip.textContent = !p ? "Arşivde yok, yeni hasta klasörü açılacak."
      : (p.h !== ad ? "Arşivde \"" + p.h + "\" olarak kayıtlı (" + p.v.length + " vizit). Yeni vizit bu klasöre eklenecek."
                    : "Arşivde var, " + p.v.length + " vizit kayıtlı. Yeni vizit bu hastaya eklenecek.");
  } else ip.textContent = "";
}

/* ---------- form durumu ----------
   Form her zaman tek bir hastaya aittir. Başka hastaya geçerken, kayıt bitince
   ya da ✕ ile kapatınca tamamen sıfırlanır: önceki hastanın tanısı, tarihi,
   teknikleri ya da dosyaları bir sonrakine taşınmaz. Ara sekmesine geçmek
   taslağı silmez (bir şeye bakıp geri dönülebilir). */
var sonKayit = null;   /* başarıyla biten son kayıt: { p, tk } */

function formuSifirla(sonucuTut){
  kilitliHasta = null; yeniDoku = null; yeniTek = {}; secilenDosyalar = []; hedefTeknik = null;
  $("nad").value = ""; $("nad").readOnly = false;
  $("ntarih").value = "";
  $("ntani").value = "";
  if(!sonucuTut) $("cikti").innerHTML = "";
  kapatmaOnayiniKaldir();
  formBasCiz();
  formCiz();
}

function formBasCiz(){
  var p = kilitliHasta;
  $("formbaslik").textContent = p ? "Vizit ekle" : "Yeni hasta";
  $("formalt").innerHTML = p
    ? '<span class="hasta-cip" style="' + dokuRenk(p.d) + '">' + esc(p.h) + '</span> · ' + esc(p.d)
      + (p.v && p.v.length ? " · " + p.v.length + " vizit kayıtlı" : "")
    : "Doku, ad, vizit tarihi ve en az bir teknik seç.";
  $("tab-yeni").textContent = p ? "Vizit ekle" : "Yeni kayıt";
  var ip = $("tanipucu");
  ip.dataset.temel = !p ? "" : (p.t ? "Hastanın kayıtlı tanısı. Değiştirmezsen aynen kalır."
                                    : "Bu hastanın kayıtlı tanısı yok.");
  taniOnizle();
}
function taniOnizle(){
  var ip = $("tanipucu"); if(!ip) return;
  var ham = $("ntani").value.trim(), std = taniStandart(ham);
  var metin = ham && std !== ham ? "Kaydedilecek: " + std : (ip.dataset.temel || "");
  ip.textContent = metin; ip.hidden = !metin;
}

function vizitEkleBaslat(p, tarih){
  formuSifirla();
  kilitliHasta = p;
  yeniDoku = p.d;
  $("nad").value = p.h; $("nad").readOnly = true;
  $("ntani").value = p.t || "";
  if(tarih) $("ntarih").value = tarih.slice(0, 4) + "-" + tarih.slice(4, 6) + "-" + tarih.slice(6, 8);
  formBasCiz();
  sekmeSec("yeni");
  formCiz();
  if(!tarih) $("ntarih").focus();
}

/* Form başlığı (Yeni hasta / Vizit ekle + ✕) ve tanı ipucu sayfaya buradan eklenir;
   böylece uygulama, index.html hangi sürümde olursa olsun çalışır. */
var FORM_STIL = ".form-bas{display:flex;align-items:flex-start;gap:14px;padding:2px 2px 2px} .form-bas-yazi{flex:1;min-width:0} .form-bas h2{font-family:\"Newsreader\",Georgia,serif;font-weight:500;font-size:25px; letter-spacing:-.014em;margin:0;line-height:1.2} .form-bas .not{margin:5px 0 0;font-size:13.5px} .hasta-cip{display:inline-flex;align-items:center;gap:7px;font-weight:650;color:var(--murekkep)} .hasta-cip::before{content:\"\";width:9px;height:9px;border-radius:50%;flex:0 0 auto; background:var(--d,var(--d-diger))} .form-bas-sag{display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end;min-height:38px} .kapat-x{ appearance:none;cursor:pointer;flex:0 0 auto;width:38px;height:38px;border-radius:50%; border:1px solid var(--cizgi);background:var(--yuzey);color:var(--murekkep-2); font-size:15px;line-height:1;display:inline-flex;align-items:center;justify-content:center; box-shadow:var(--golge-1);transition:background .14s,border-color .14s,color .14s; } .kapat-x:hover,.kapat-x:focus-visible{background:var(--yuzey-2);border-color:var(--vurgu-cizgi); color:var(--murekkep);outline:none} .kapat-x:disabled{opacity:.38;cursor:default}";
function formIskeletiKur(){
  if(!$("form-bas-stil")){
    var st = document.createElement("style");
    st.id = "form-bas-stil"; st.textContent = FORM_STIL;
    document.head.appendChild(st);
  }
  if(!$("formbas")){
    var eski = $("kilitkutu"); if(eski) eski.remove();
    var form = document.querySelector("#panel-yeni .form");
    var bas = document.createElement("div");
    bas.className = "form-bas"; bas.id = "formbas";
    bas.innerHTML = '<div class="form-bas-yazi"><h2 id="formbaslik">Yeni hasta</h2><p class="not" id="formalt"></p></div>'
      + '<div class="form-bas-sag" id="formsag">'
      +   '<button type="button" class="kapat-x" id="formkapat" title="Kapat (Esc)" aria-label="Formu kapat">✕</button>'
      + '</div>';
    form.insertBefore(bas, form.firstChild);
  }
  if(!$("tanipucu")){
    var ip = document.createElement("p");
    ip.className = "not"; ip.id = "tanipucu"; ip.hidden = true; ip.style.margin = "8px 0 0";
    $("ntani").insertAdjacentElement("afterend", ip);
  }
}

/* Kaydedilmemiş bir şey var mı? (hastanın kilitli olması tek başına sayılmaz) */
function taslakVar(){
  var p = kilitliHasta, tani = $("ntani").value.trim();
  if(secilenDosyalar.length || seciliTeknikler().length || $("ntarih").value) return true;
  if(!p && ($("nad").value.trim() || yeniDoku)) return true;
  return p ? (!!tani && nrm(tani) !== nrm(p.t || "")) : !!tani;
}
function yuklemeSuruyor(){ return !$("iptal").hidden; }

function formuKapat(){
  if(yuklemeSuruyor()) return;
  if(!taslakVar()){ formuSifirla(); sekmeSec("ara"); return; }
  var sag = $("formsag");
  if(sag.querySelector(".onay")) return;
  var mesaj = secilenDosyalar.length
    ? secilenDosyalar.length + " görüntü henüz yüklenmedi. Kapatılsın mı?"
    : "Girdiğin bilgiler silinsin mi?";
  var onay = document.createElement("span");
  onay.className = "onay";
  onay.innerHTML = esc(mesaj) + ' <button type="button" class="evet">Kapat</button><button type="button" class="hayir">Vazgeç</button>';
  $("formkapat").hidden = true;
  sag.appendChild(onay);
  onay.querySelector(".hayir").addEventListener("click", kapatmaOnayiniKaldir);
  onay.querySelector(".evet").addEventListener("click", function(){ formuSifirla(); sekmeSec("ara"); });
  onay.querySelector(".hayir").focus();
}
function kapatmaOnayiniKaldir(){
  var o = $("formsag").querySelector(".onay"); if(o) o.remove();
  $("formkapat").hidden = false;
}

function kayitOlustur(){
  var doku = yeniDoku, ad = $("nad").value.trim(), tk = tarihKodu();
  var tekler = seciliTeknikler(), tani = taniStandart($("ntani").value.trim());
  var yuklenecek = secilenDosyalar.filter(function(x){ return x.t; });
  /* Tanı yalnızca değiştiyse yazılır; boş bırakmak mevcut tanıya dokunmaz. */
  var mevcutHasta = hastaBul(doku, ad);
  if(mevcutHasta) ad = mevcutHasta.h;   /* yazim farki olsa da (I/İ, U/Ü, S/Ş) arsivdeki mevcut klasor kullanilir */
  var taniYaz = !!tani && nrm(tani) !== nrm((mevcutHasta && mevcutHasta.t) || "");
  var tamam = [], yukSay = {};   /* gönderilen/var olan dosyalar · teknik başına yeni yüklenen */
  durduruldu = false;

  var cikti = $("cikti");
  cikti.innerHTML = "";
  $("olustur").disabled = true;
  $("iptal").hidden = false;
  $("formkapat").disabled = true;
  kapatmaOnayiniKaldir();
  $("ilerleme").hidden = yuklenecek.length === 0;
  $("pfill").style.width = "0%";

  function satir(m, sinif){
    cikti.insertAdjacentHTML("beforeend", '<div class="serit ' + (sinif || "") + '" style="margin-top:8px">' + esc(m) + "</div>");
  }

  var hastaKlasor = null, vizitKlasor = null, tekKlasor = {};
  var yuklendi = 0, atlandi = 0, basarisiz = [];

  klasorSagla(doku, kokId)
    .then(function(d){
      /* Var olan hastanin klasoru adla degil kimlikle bulunur; yazim farki yeni klasor acmaz. */
      if(!mevcutHasta || !mevcutHasta.g) return klasorSagla(ad, d.id);
      return istek(API + "/files/" + mevcutHasta.g + "?fields=id,name,trashed")
        .then(function(f){ return (f && f.id && !f.trashed) ? f : klasorSagla(ad, d.id); })
        .catch(function(){ return klasorSagla(ad, d.id); });
    })
    .then(function(h){ hastaKlasor = h; return klasorSagla(tk, h.id); })
    .then(function(v){
      vizitKlasor = v;
      var z = Promise.resolve();
      tekler.forEach(function(t){
        z = z.then(function(){ return klasorSagla(t, v.id).then(function(f){ tekKlasor[t] = f; }); });
      });
      return z;
    })
    .then(function(){
      satir("Klasörler hazır: " + KOK_AD + " / " + doku + " / " + ad + " / " + tk, "iyi");
      if(!taniYaz) return null;
      return hepsiniListele("'" + hastaKlasor.id + "' in parents and trashed = false", "id,name,mimeType")
        .then(function(l){
          var eskiler = l.filter(function(x){ return x.mimeType !== KLASOR && x.name.indexOf("TANI - ") === 0; });
          return metinDosyasi("TANI - " + dosyaAdiTemiz(tani) + ".txt", "TANI: " + tani + "\n", hastaKlasor.id)
            .then(function(){ return Promise.all(eskiler.map(function(x){ return copeAt(x.id).catch(function(){}); })); })
            .then(function(){ satir("Tanı kaydedildi: " + tani, "iyi"); });
        });
    })
    .then(function(){
      if(!yuklenecek.length) return null;
      var toplamBayt = yuklenecek.reduce(function(a, x){ return a + x.f.size; }, 0);
      var gidenBayt = 0;
      var mevcut = {};
      var z = Promise.resolve();
      tekler.forEach(function(t){
        z = z.then(function(){
          return hepsiniListele("'" + tekKlasor[t].id + "' in parents and trashed = false", "id,name")
            .then(function(l){ mevcut[t] = {}; l.forEach(function(f){ mevcut[t][f.name] = 1; }); });
        });
      });
      yuklenecek.forEach(function(x, i){
        z = z.then(function(){
          if(durduruldu) return null;
          $("ptext").textContent = x.t + " — " + x.f.name;
          $("pnum").textContent = (i + 1) + " / " + yuklenecek.length;
          if(mevcut[x.t] && mevcut[x.t][x.f.name]){
            atlandi++; tamam.push(x); gidenBayt += x.f.size;
            $("pfill").style.width = Math.round(100 * gidenBayt / toplamBayt) + "%";
            return null;
          }
          var oncekiBayt = gidenBayt;
          return dosyaYukle(x.f, tekKlasor[x.t].id, x.f.name, function(giden){
            var t = oncekiBayt + giden;
            $("pfill").style.width = Math.round(100 * t / toplamBayt) + "%";
          }).then(function(){
            yuklendi++; tamam.push(x); yukSay[x.t] = (yukSay[x.t] || 0) + 1;
          }).catch(function(err){
            basarisiz.push({ ad: x.f.name, mesaj: err.message });
          }).then(function(){
            gidenBayt = oncekiBayt + x.f.size;
            $("pfill").style.width = Math.round(100 * gidenBayt / toplamBayt) + "%";
          });
        });
      });
      return z.then(function(){
        var parca = [];
        if(yuklendi) parca.push(yuklendi + " yüklendi");
        if(atlandi) parca.push(atlandi + " zaten vardı");
        if(basarisiz.length) parca.push(basarisiz.length + " yüklenemedi");
        if(durduruldu) parca.push("durduruldu");
        satir("Görüntüler · " + parca.join(", "), basarisiz.length ? "kotu" : "iyi");
        basarisiz.slice(0, 10).forEach(function(b){ satir(b.ad + " — " + b.mesaj, "kotu"); });
      });
    })
    .then(function(){
      /* dizini güncelle */
      var p = hastaBul(doku, ad);
      if(!p){ p = { d: doku, h: ad, t: "", g: hastaKlasor.id, v: [] }; VERI.push(p); }
      p.g = hastaKlasor.id;
      if(taniYaz) p.t = tani;
      var v = null;
      for(var i = 0; i < p.v.length; i++){ if(p.v[i].t === tk){ v = p.v[i]; break; } }
      if(!v){ v = { t: tk, id: vizitKlasor.id, k: {} }; p.v.push(v); }
      v.id = vizitKlasor.id;
      tekler.forEach(function(t){
        var eski = v.k[t] ? (v.k[t].n || 0) : 0;
        v.k[t] = { id: tekKlasor[t].id, n: eski + (yukSay[t] || 0) };
      });
      hazirla(); dizinKaydet(); cipleriKur(); ciz();

      var link = '<a href="https://drive.google.com/drive/folders/' + esc(vizitKlasor.id)
               + '" target="_blank" rel="noopener">Drive’da aç →</a>';
      var kalan = yuklenecek.filter(function(x){ return tamam.indexOf(x) < 0; });
      if(kalan.length){
        /* gitmeyenler listede kalır; form bu hastada açık kalır */
        secilenDosyalar = kalan;
        cikti.insertAdjacentHTML("beforeend",
          '<div class="serit uyari" style="margin-top:10px">' + kalan.length + ' görüntü gönderilemedi, listede bekliyor. '
          + '<b>Kaydı oluştur</b>’a yeniden basınca yalnızca bunlar gider. ' + link + '</div>');
        dosyaSatirlariCiz();
      } else {
        sonKayit = { p: p, tk: tk };
        cikti.insertAdjacentHTML("beforeend",
          '<div class="serit iyi" style="margin-top:10px"><b>Kayıt hazır:</b> ' + esc(ad) + ' · ' + esc(gunAy(tk)) + '. ' + link
          + '<div style="margin-top:8px;display:flex;gap:10px;align-items:center;flex-wrap:wrap">'
          +   '<button type="button" class="dg dg-mini" data-aynivizit>Bu vizite başka görüntü ekle</button>'
          +   '<span class="not">Form bir sonraki hasta için temizlendi.</span></div></div>');
        formuSifirla(true);
      }
    })
    .catch(function(err){
      satir("İşlem yarıda kaldı: " + err.message, "kotu");
    })
    .then(function(){
      $("olustur").disabled = false;
      $("iptal").hidden = true;
      $("formkapat").disabled = false;
      $("ilerleme").hidden = true;
      $("ptext").textContent = ""; $("pnum").textContent = "";
      yolCiz();
    });
}

/* =========================================================
   8b. TANI STANDARDI
   Kurallar: uvea lezyonlarında KOROİD / SİLİYER CİSİM / İRİS ayrımı UVEA
   olarak yazılır; taraf bilgisi (sağ/sol/bilateral) tanıya girmez; aynı tanının
   yazım farkları (NEVUS/NEVÜS, MELANOMU/MELANOM, HEMANGİOM/HEMANJİYOM…) tek
   biçimde toplanır. Yeni girilen tanı kaydedilirken de aynı kural uygulanır.
   ========================================================= */
var TANI_KELIME = {
  KONJONKTIVA:"KONJONKTİVA", KONJONTIVA:"KONJONKTİVA", "KONJONTİVA":"KONJONKTİVA", ONJONTIVA:"KONJONKTİVA",
  "ONJONTİVA":"KONJONKTİVA", KONJONKTIVAL:"KONJONKTİVA", "KONJONKTİVAL":"KONJONKTİVA",
  ORBITA:"ORBİTA", ORBITAL:"ORBİTA", "ORBİTAL":"ORBİTA",
  RETINA:"RETİNA", RETINAL:"RETİNA", "RETİNAL":"RETİNA",
  KOROID:"KOROİD", KORORID:"KOROİD", IRIS:"İRİS", SILIYER:"SİLİYER", CISIM:"CİSİM",
  NEVUS:"NEVÜS", NEVUSU:"NEVÜS", "NEVÜSÜ":"NEVÜS",
  MELANOMU:"MELANOM", MELANOMA:"MELANOM",
  METASTAZI:"METASTAZ", "METASTAZİ":"METASTAZ",
  HEMANGIOM:"HEMANJİYOM", "HEMANGİOM":"HEMANJİYOM", HEMANJIOM:"HEMANJİYOM", "HEMANJİOM":"HEMANJİYOM",
  "HEAMGİOM":"HEMANJİYOM", HEAMGIOM:"HEMANJİYOM", HEMANJIYOM:"HEMANJİYOM", "HEMANJİYOMU":"HEMANJİYOM",
  HEMANGIOBLASTOM:"HEMANJİYOBLASTOM", "HEMANGİOBLASTOM":"HEMANJİYOBLASTOM", "HEMANJİOBLASTOM":"HEMANJİYOBLASTOM",
  LENFANGIOM:"LENFANJİYOM", "LENFANGİOM":"LENFANJİYOM",
  OSTEOMU:"OSTEOM",
  RETINOBLASTOM:"RETİNOBLASTOM", RETINOBLASTOMA:"RETİNOBLASTOM", "RETİNOBLASTOMA":"RETİNOBLASTOM",
  "RETİNOBLASOM":"RETİNOBLASTOM", RETINOBLASOM:"RETİNOBLASTOM",
  ASTROSITOM:"ASTROSİTOM",
  "MELANOSİTOMU":"MELANOSİTOM", MELANOSITOM:"MELANOSİTOM", MELANOSITOMU:"MELANOSİTOM",
  "MELANOSİTOZİS":"MELANOSİTOZ", MELANOSITOZIS:"MELANOSİTOZ", MELANOSITOZ:"MELANOSİTOZ",
  "MELANOZİS":"MELANOSİTOZ", MELANOZIS:"MELANOSİTOZ",
  "LOSEMİK":"LÖSEMİK", LOSEMIK:"LÖSEMİK", OKULER:"OKÜLER", "İNTRAOKULER":"İNTRAOKÜLER", INTRAOKULER:"İNTRAOKÜLER",
  KIST:"KİST", "KİSTİ":"KİST", KISTI:"KİST",
  NODUL:"NODÜL", "NODULÜ":"NODÜL", "NODÜLÜ":"NODÜL",
  PECHR:"PEHCR", KOMBINE:"KOMBİNE", HAMARTOMU:"HAMARTOM",
  PLEOMORFIK:"PLEOMORFİK", KAPILLER:"KAPİLLER", SKLEROMALAZI:"SKLEROMALAZİ", OPASITE:"OPASİTE",
  PUPILLER:"PUPİLLER", INFLAMASYON:"İNFLAMASYON", PSODOTUMOR:"PSÖDOTÜMÖR", "PSÖDOTUMOR":"PSÖDOTÜMÖR",
  MEDULLOEPITELYOM:"MEDULLOEPİTELYOM", MEDULLOEPITELYOMA:"MEDULLOEPİTELYOM", "MEDULLOEPİTELYOMA":"MEDULLOEPİTELYOM",
  LAKRIMAL:"LAKRİMAL", GLAND:"BEZ", KORNEAL:"KORNEA"
};
var TANI_TARAF = { "SAĞ":1, SAG:1, SOL:1, "BİLATERAL":1, BILATERAL:1, OD:1, OS:1, OU:1 };
var TANI_ISTISNA = {
  "CB MEDULLOEPİTELYOM":"SİLİYER CİSİM MEDULLOEPİTELYOM",
  "KOROİD NEVÜS HALO":"UVEA HALO NEVÜS",
  "UVEA CHRPE":"RPE CHRPE",
  "ENUC SOKET":"ANOFTALMİK SOKET",
  "ORBİTA DERMOİD":"ORBİTA DERMOİD KİST",
  "OKÜLER-DERMAL MELANOSİTOZ":"OKÜLODERMAL MELANOSİTOZ",
  "OKULODERMAL MELANOSİTOZ":"OKÜLODERMAL MELANOSİTOZ",
  "SUBRETİNAL KAN":"SUBRETİNAL KANAMA",
  "RETİNA TAMOXIFEN TOX":"RETİNA TAMOKSİFEN TOKSİSİTESİ",
  "RPE KOMBİNE HAMARTOM":"RETİNA VE RPE KOMBİNE HAMARTOM",
  "KONJONKTİVA SKLEROMALAZİ":"SKLEROMALAZİ",
  "ROSAI DORFMAN":"ROSAI-DORFMAN",
  "PSÖDOTÜMÖR ORBİTA":"ORBİTA PSÖDOTÜMÖR",
  "ORBİTA SEBASE KANSER":"ORBİTA SEBASE KARSİNOM",
  "RETİNA RETİNOBLASTOM":"RETİNOBLASTOM",
  "RETİNOBLASTOM ONSEGMENT":"RETİNOBLASTOM ÖN SEGMENT TUTULUMU",
  "OPTİK SİNİR MELANOSİTOM":"OPTİK DİSK MELANOSİTOM",
  "OPTİK SİNİR OPTİK GLİOM":"OPTİK SİNİR GLİOM",
  "RETİNA VPT":"RETİNA VAZOPROLİFERATİF TÜMÖR",
  /* konjonktiva SCC ve CIN, OSSN olarak tek tanıda toplanır */
  "KONJONKTİVA SCC":"KONJONKTİVA OSSN",
  "KONJONKTİVA CIN":"KONJONKTİVA OSSN",
  "KONJONKTİVA CİN":"KONJONKTİVA OSSN",
  "KONJONKTİVA-KORNEA SCC":"KONJONKTİVA OSSN"
};
var UVEA_LEZYON = { "MELANOM":1, "NEVÜS":1, "HALO NEVÜS":1, "METASTAZ":1, "HEMANJİYOM":1, "OSTEOM":1,
                    "LENFOMA":1, "MELANOSİTOZ":1, "PEHCR":1, "HİPERPİGMENTASYON":1 };
var UVEA_YER = /^(?:(?:KOROİD|SİLİYER CİSİM|CB|İRİS|UVEA)\s+)+/;

function taniStandart(ham){
  var s = trUpper(String(ham || "")).replace(/\s*-\s*/g, "-").replace(/\s+/g, " ").trim();
  if(!s) return "";
  s = s.split(" ").map(function(k){
    return k.split("-").map(function(p){ return TANI_KELIME[p] || p; }).join("-");
  }).filter(function(k){ return !TANI_TARAF[k]; }).join(" ");
  if(TANI_ISTISNA[s]) s = TANI_ISTISNA[s];
  var m = UVEA_YER.exec(s);
  if(m){
    var lez = s.slice(m[0].length);
    if(UVEA_LEZYON[lez]) s = "UVEA " + lez;
  }
  return s;
}

window.__taniStandart = taniStandart;   /* testler için */

/* Öneri listesi: arşivde zaten standart biçimde duran tanılar, sık kullanılan önce */
function taniListesiGuncelle(){
  var dl = $("tanilistesi");
  if(!dl){ dl = document.createElement("datalist"); dl.id = "tanilistesi"; document.body.appendChild(dl); }
  var say = {};
  VERI.forEach(function(p){ var t = taniStandart(p.t); if(t) say[t] = (say[t] || 0) + 1; });
  dl.innerHTML = Object.keys(say).sort(function(a, b){ return say[b] - say[a] || (a < b ? -1 : 1); })
    .map(function(t){ return '<option value="' + esc(t) + '">'; }).join("");
}

/* Bir hastanın tanısını Drive'a yazar: yeni TANI dosyası açılır, eskiler çöp kutusuna gider. */
function taniYazHasta(p, metin){
  return hepsiniListele("'" + p.g + "' in parents and trashed = false", "id,name,mimeType")
    .then(function(l){
      var eskiler = l.filter(function(x){ return x.mimeType !== KLASOR && (x.name === "TANI.txt" || x.name.indexOf("TANI - ") === 0); });
      var adim = metin ? metinDosyasi("TANI - " + dosyaAdiTemiz(metin) + ".txt", "TANI: " + metin + "\n", p.g) : Promise.resolve();
      return adim.then(function(){
        return Promise.all(eskiler.map(function(x){ return copeAt(x.id).catch(function(){}); }));
      });
    })
    .then(function(){ p.t = metin; });
}

/* Standarda uymayan tanılar: eski → yeni gruplar. Tanı alanında hasta adı duranlar ayrıca işaretlenir. */
function taniOnerileri(){
  var adlar = {};
  VERI.forEach(function(p){ adlar[nrm(p.h)] = 1; });
  var gruplar = {}, liste = [];
  VERI.forEach(function(p){
    if(!p.t) return;
    var yeni, supheli = false;
    if(adlar[nrm(p.t)]){ yeni = ""; supheli = true; }
    else { yeni = taniStandart(p.t); if(yeni === p.t) return; }
    var k = p.t + "\u0000" + yeni;
    if(!gruplar[k]){ gruplar[k] = { eski: p.t, yeni: yeni, supheli: supheli, hastalar: [] }; liste.push(gruplar[k]); }
    gruplar[k].hastalar.push(p);
  });
  liste.sort(function(a, b){
    if(a.supheli !== b.supheli) return a.supheli ? 1 : -1;
    return a.yeni < b.yeni ? -1 : (a.yeni > b.yeni ? 1 : (a.eski < b.eski ? -1 : 1));
  });
  return liste;
}

var kipAcik = null;
function kipKapat(){
  if(!kipAcik) return;
  document.removeEventListener("keydown", kipKapat.tus);
  kipAcik.remove(); kipAcik = null;
}
kipKapat.tus = function(e){ if(e.key === "Escape" && kipAcik && !kipAcik.dataset.mesgul) kipKapat(); };
function kipAc(icerik){
  kipKapat();
  var kap = document.createElement("div");
  kap.className = "kip";
  kap.innerHTML = '<div class="kip-kutu" role="dialog" aria-modal="true">' + icerik + '</div>';
  kap.addEventListener("click", function(e){ if(e.target === kap && !kap.dataset.mesgul) kipKapat(); });
  document.body.appendChild(kap);
  document.addEventListener("keydown", kipKapat.tus);
  kipAcik = kap;
  return kap;
}

function standartPaneliAc(){
  var oneriler = taniOnerileri();
  var hastaSay = oneriler.reduce(function(a, g){ return a + (g.supheli ? 0 : g.hastalar.length); }, 0);
  var kap = kipAc(
      '<div class="kip-bas"><div><h3>Tanı standardı</h3>'
    + '<p class="not">KOROİD, SİLİYER CİSİM ve İRİS ayrımı uvea lezyonlarında UVEA olarak yazılır; taraf bilgisi tanıya girmez; '
    + 'aynı tanının farklı yazımları tek biçimde toplanır. Eski TANI dosyaları çöp kutusuna gider.</p></div>'
    + '<button type="button" class="kapat-x" data-kipkapat aria-label="Kapat">✕</button></div>'
    + (oneriler.length
        ? '<div class="std-liste">' + oneriler.map(function(g, i){
            return '<label class="std-satir' + (g.supheli ? ' supheli' : '') + '">'
              + '<input type="checkbox" data-std="' + i + '"' + (g.supheli ? '' : ' checked') + '>'
              + '<span class="std-eski">' + esc(g.eski) + '</span><span class="std-ok">→</span>'
              + '<span class="std-yeni">' + (g.supheli ? '<i>tanıyı sil (tanı yerine isim yazılmış)</i>' : esc(g.yeni)) + '</span>'
              + '<span class="std-say sayi">' + g.hastalar.length + '</span></label>';
          }).join("") + '</div>'
        : '<div class="serit iyi">Bütün tanılar standarda uygun.</div>')
    + '<div class="kip-alt"><span class="durum" data-stddurum>'
    + (oneriler.length ? '<b class="sayi">' + hastaSay + '</b> hastanın tanısı düzeltilecek.' : '') + '</span>'
    + (oneriler.length ? '<button type="button" class="dg dg-ana" data-stduygula>Seçilenleri uygula</button>' : '')
    + '<button type="button" class="dg" data-kipkapat>Kapat</button></div>'
  );
  kap.querySelectorAll("[data-kipkapat]").forEach(function(b){ b.addEventListener("click", kipKapat); });
  var durum = kap.querySelector("[data-stddurum]");
  function secili(){
    return Array.prototype.filter.call(kap.querySelectorAll("[data-std]"), function(c){ return c.checked; })
      .map(function(c){ return oneriler[parseInt(c.dataset.std, 10)]; });
  }
  kap.querySelectorAll("[data-std]").forEach(function(c){
    c.addEventListener("change", function(){
      var n = secili().reduce(function(a, g){ return a + g.hastalar.length; }, 0);
      durum.innerHTML = '<b class="sayi">' + n + '</b> hastanın tanısı düzeltilecek.';
    });
  });
  var uygula = kap.querySelector("[data-stduygula]");
  if(!uygula) return;
  uygula.addEventListener("click", function(){
    var isler = [];
    secili().forEach(function(g){ g.hastalar.forEach(function(p){ isler.push({ p: p, yeni: g.yeni }); }); });
    if(!isler.length){ durum.textContent = "Seçili satır yok."; return; }
    kap.dataset.mesgul = "1";
    uygula.disabled = true;
    kap.querySelectorAll("[data-std],[data-kipkapat]").forEach(function(x){ x.disabled = true; });
    var biten = 0, hata = 0;
    durum.textContent = "Düzeltiliyor… 0 / " + isler.length;
    sinirliParalel(isler, 3, function(x){
      return taniYazHasta(x.p, x.yeni)
        .catch(function(){ hata++; })
        .then(function(){ biten++; durum.textContent = "Düzeltiliyor… " + biten + " / " + isler.length; });
    }).then(function(){
      hazirla(); dizinKaydet(); cipleriKur(); ciz(); taniListesiGuncelle();
      delete kap.dataset.mesgul;
      kap.querySelectorAll("[data-kipkapat]").forEach(function(x){ x.disabled = false; });
      var mesaj = (isler.length - hata) + " hastanın tanısı standart biçime getirildi."
        + (hata ? " " + hata + " hastada hata oldu; tekrar deneyebilirsin." : "");
      durum.className = "durum " + (hata ? "kotu" : "iyi");
      durum.textContent = mesaj;
      durumYaz(mesaj, hata ? "kotu" : "iyi");
    });
  });
}

/* =========================================================
   8c. EXCEL — filtrelenmiş listeyi dışa aktarma
   Küçük bir XLSX yazıcısı: dosyada yazar olarak yalnız "Hidayet Sener" bulunur.
   ========================================================= */
var XLSX_YAZAR = "Hidayet Sener";
var CRC_TABLO = (function(){
  var t = new Uint32Array(256);
  for(var n = 0; n < 256; n++){ var c = n; for(var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c >>> 0; }
  return t;
})();
function crc32(b){ var c = 0xFFFFFFFF; for(var i = 0; i < b.length; i++) c = CRC_TABLO[(c ^ b[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function zipYap(dosyalar){
  var enc = new TextEncoder(), parcalar = [], merkez = [], konum = 0;
  function u16(v){ return [v & 255, (v >>> 8) & 255]; }
  function u32(v){ return [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]; }
  dosyalar.forEach(function(f){
    var ad = enc.encode(f.ad), veri = enc.encode(f.icerik), crc = crc32(veri);
    var bas = [].concat([0x50,0x4B,0x03,0x04], u16(20), u16(0x0800), u16(0), u16(0), u16(0x21),
                        u32(crc), u32(veri.length), u32(veri.length), u16(ad.length), u16(0));
    parcalar.push(new Uint8Array(bas), ad, veri);
    merkez.push({ ad: ad, crc: crc, n: veri.length, konum: konum });
    konum += bas.length + ad.length + veri.length;
  });
  var mBas = konum, mUzun = 0;
  merkez.forEach(function(m){
    var h = [].concat([0x50,0x4B,0x01,0x02], u16(20), u16(20), u16(0x0800), u16(0), u16(0), u16(0x21),
                      u32(m.crc), u32(m.n), u32(m.n), u16(m.ad.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(m.konum));
    parcalar.push(new Uint8Array(h), m.ad);
    mUzun += h.length + m.ad.length;
  });
  parcalar.push(new Uint8Array([].concat([0x50,0x4B,0x05,0x06], u16(0), u16(0), u16(merkez.length), u16(merkez.length),
                                         u32(mUzun), u32(mBas), u16(0))));
  var toplam = parcalar.reduce(function(a, p){ return a + p.length; }, 0), out = new Uint8Array(toplam), o = 0;
  parcalar.forEach(function(p){ out.set(p, o); o += p.length; });
  return out;
}
function xmlKac(s){
  return String(s == null ? "" : s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function sutunHarf(i){ var s = ""; i++; while(i > 0){ var m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; }
function excelTarih(t){
  var m = /^(\d{4})(\d{2})(\d{2})$/.exec(String(t || "")) || /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(t || ""));
  if(!m) return null;
  return Math.round((Date.UTC(+m[1], +m[2] - 1, +m[3]) - Date.UTC(1899, 11, 30)) / 86400000);
}
/* sayfalar: [{ ad, sutunlar:[{b:başlık, g:genişlik, tarih:bool}], satirlar:[[...]] }] */
function xlsxYap(sayfalar){
  var simdi = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  var dosyalar = [];
  var ct = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + sayfalar.map(function(s, i){ return '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'; }).join("")
    + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>';
  dosyalar.push({ ad: "[Content_Types].xml", icerik: ct });
  dosyalar.push({ ad: "_rels/.rels", icerik: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>' });
  dosyalar.push({ ad: "docProps/core.xml", icerik: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
    + '<dc:creator>' + XLSX_YAZAR + '</dc:creator><cp:lastModifiedBy>' + XLSX_YAZAR + '</cp:lastModifiedBy>'
    + '<dcterms:created xsi:type="dcterms:W3CDTF">' + simdi + '</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">' + simdi + '</dcterms:modified></cp:coreProperties>' });
  var tanimlar = [];
  dosyalar.push({ ad: "xl/_rels/workbook.xml.rels", icerik: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + sayfalar.map(function(s, i){ return '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>'; }).join("")
    + '<Relationship Id="rId' + (sayfalar.length + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>' });
  dosyalar.push({ ad: "xl/styles.xml", icerik: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<numFmts count="1"><numFmt numFmtId="164" formatCode="dd.mm.yyyy"/></numFmts>'
    + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>'
    + '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'
    + '<fill><patternFill patternType="solid"><fgColor rgb="FFE2EFEE"/><bgColor indexed="64"/></patternFill></fill></fills>'
    + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + '<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
    + '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>'
    + '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>'
    + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>' });
  sayfalar.forEach(function(s, si){
    var sonSutun = sutunHarf(s.sutunlar.length - 1), sonSatir = s.satirlar.length + 1;
    var satirXml = ['<row r="1">' + s.sutunlar.map(function(c, ci){
      return '<c r="' + sutunHarf(ci) + '1" t="inlineStr" s="1"><is><t>' + xmlKac(c.b) + '</t></is></c>'; }).join("") + '</row>'];
    s.satirlar.forEach(function(r, ri){
      var n = ri + 2;
      satirXml.push('<row r="' + n + '">' + r.map(function(v, ci){
        var ref = sutunHarf(ci) + n;
        if(v == null || v === "") return "";
        if(s.sutunlar[ci].tarih){ var d = excelTarih(v); if(d != null) return '<c r="' + ref + '" s="2"><v>' + d + '</v></c>'; }
        if(typeof v === "number" && isFinite(v)) return '<c r="' + ref + '"><v>' + v + '</v></c>';
        return '<c r="' + ref + '" t="inlineStr"><is><t xml:space="preserve">' + xmlKac(v) + '</t></is></c>';
      }).join("") + '</row>');
    });
    var DL = "\u0024", TK = "\u0027";   /* $ ve ' karakterleri: aralık adresi için */
    tanimlar.push('<definedName name="_xlnm._FilterDatabase" localSheetId="' + si + '" hidden="1">' + TK
      + xmlKac(s.ad).split(TK).join(TK + TK) + TK + "!" + DL + "A" + DL + "1:" + DL + sonSutun + DL + sonSatir + '</definedName>');
    dosyalar.push({ ad: "xl/worksheets/sheet" + (si + 1) + ".xml", icerik: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
      + '<sheetViews><sheetView workbookViewId="0"' + (si === 0 ? ' tabSelected="1"' : '') + '><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
      + '<cols>' + s.sutunlar.map(function(c, ci){ return '<col min="' + (ci + 1) + '" max="' + (ci + 1) + '" width="' + (c.g || 14) + '" customWidth="1"/>'; }).join("") + '</cols>'
      + '<sheetData>' + satirXml.join("") + '</sheetData>'
      + '<autoFilter ref="A1:' + sonSutun + sonSatir + '"/></worksheet>' });
  });
  dosyalar.splice(4, 0, { ad: "xl/workbook.xml", icerik: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + '<sheets>' + sayfalar.map(function(s, i){ return '<sheet name="' + xmlKac(s.ad) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>'; }).join("") + '</sheets>'
    + '<definedNames>' + tanimlar.join("") + '</definedNames></workbook>' });
  return zipYap(dosyalar);
}
function dosyaIndir(veri, ad, tur){
  var blob = new Blob([veri], { type: tur });
  try{
    var dosya = new File([blob], ad, { type: tur });
    if(navigator.canShare && navigator.canShare({ files: [dosya] }) && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent)){
      return navigator.share({ files: [dosya], title: ad }).catch(function(){});
    }
  }catch(e){}
  var a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = ad;
  document.body.appendChild(a); a.click();
  setTimeout(function(){ URL.revokeObjectURL(a.href); a.remove(); }, 1500);
  return Promise.resolve();
}
function bugunYazi(){ var d = new Date(); return ("0" + d.getDate()).slice(-2) + "." + ("0" + (d.getMonth() + 1)).slice(-2) + "." + d.getFullYear(); }
function exceleAktar(){
  var liste = eslesenler();
  if(!liste.length){ durumYaz("Aktarılacak hasta yok.", ""); return; }
  var satirlar = liste.map(function(p){
    var tekler = Object.keys(p._tek || {}).sort(function(a, b){ return TEKNIKLER.indexOf(a) - TEKNIKLER.indexOf(b); });
    return [p.h, p.d, p.t || "", p.v.length, p.v.length ? p.v[0].t : "", p.v.length ? p.v[p.v.length - 1].t : "",
            tekler.join(", "), p._dosya || 0, "https://drive.google.com/drive/folders/" + p.g];
  });
  var veri = xlsxYap([{ ad: "Arşiv", sutunlar: [
      { b: "Hasta", g: 30 }, { b: "Doku", g: 16 }, { b: "Tanı", g: 34 }, { b: "Vizit", g: 8 },
      { b: "İlk vizit", g: 12, tarih: true }, { b: "Son vizit", g: 12, tarih: true },
      { b: "Teknikler", g: 34 }, { b: "Görüntü", g: 10 }, { b: "Drive", g: 60 } ], satirlar: satirlar }]);
  dosyaIndir(veri, "Arşiv listesi " + bugunYazi() + ".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  durumYaz(liste.length + " hasta Excel'e aktarıldı.", "iyi");
}

/* =========================================================
   8d. KARŞILAŞTIRMA — aynı tekniği iki vizitte yan yana
   ========================================================= */
var karsDurum = null;
function teknikDosyalari(p, vt, tek){
  var anahtar = p.g + "|" + vt + "|" + tek;
  if(galeriOnbellek[anahtar]) return Promise.resolve(galeriOnbellek[anahtar]);
  var v = null;
  for(var i = 0; i < p.v.length; i++){ if(p.v[i].t === vt){ v = p.v[i]; break; } }
  if(!v || !v.k[tek]) return Promise.resolve([]);
  return hepsiniListele("'" + v.k[tek].id + "' in parents and trashed = false", "id,name,mimeType,size,thumbnailLink,webViewLink")
    .then(function(d){
      d = d.filter(function(f){ return f.mimeType !== KLASOR; })
           .sort(function(a, b){ return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0); });
      galeriOnbellek[anahtar] = d; return d;
    });
}
function karsVizitleri(p, tek){ return p.v.filter(function(v){ return !!v.k[tek]; }).map(function(v){ return v.t; }); }
function karsilastirAc(p){
  var say = {};
  p.v.forEach(function(v){ Object.keys(v.k).forEach(function(k){ say[k] = (say[k] || 0) + 1; }); });
  var tekler = Object.keys(say).sort(function(a, b){
    return (say[b] >= 2) - (say[a] >= 2) || TEKNIKLER.indexOf(a) - TEKNIKLER.indexOf(b);
  });
  if(!tekler.length){ durumYaz("Bu hastada teknik klasörü yok.", ""); return; }
  karsKapat();
  var kap = document.createElement("div");
  kap.className = "kars";
  kap.innerHTML =
      '<div class="kars-ust"><span class="kars-ad">' + esc(p.h) + '</span>'
    + '<span class="kars-cipler">' + tekler.map(function(t){ return '<button type="button" class="kars-cip" data-ktek="' + esc(t) + '">' + esc(t) + '</button>'; }).join("") + '</span>'
    + '<label class="kars-esz"><input type="checkbox" data-kesz checked> Birlikte gez</label>'
    + '<button type="button" class="dg dg-mini" data-kkapat>Kapat ✕</button></div>'
    + '<div class="kars-panolar">'
    + ['sol', 'sag'].map(function(y){
        return '<div class="kars-pano" data-pano="' + y + '"><div class="kars-pbas">'
          + '<select data-kvt aria-label="Vizit"></select>'
          + '<span class="kars-sayac sayi" data-ksay></span>'
          + '<button type="button" class="kars-gez" data-kgez="-1" aria-label="Önceki">‹</button>'
          + '<button type="button" class="kars-gez" data-kgez="1" aria-label="Sonraki">›</button></div>'
          + '<div class="kars-resim"><img data-kimg alt=""><span class="not" data-kbos></span></div>'
          + '<div class="kars-dad" data-kad></div></div>';
      }).join("")
    + '</div>';
  document.body.appendChild(kap);
  karsDurum = { kap: kap, p: p, tek: null, esz: true, pano: { sol: { vt: null, i: 0, d: [] }, sag: { vt: null, i: 0, d: [] } } };
  kap.querySelector("[data-kkapat]").addEventListener("click", karsKapat);
  kap.querySelector("[data-kesz]").addEventListener("change", function(){ karsDurum.esz = this.checked; });
  kap.querySelectorAll("[data-ktek]").forEach(function(b){ b.addEventListener("click", function(){ karsTeknik(b.dataset.ktek); }); });
  kap.querySelectorAll(".kars-pano").forEach(function(el){
    var y = el.dataset.pano;
    el.querySelector("[data-kvt]").addEventListener("change", function(){ karsVizit(y, this.value); });
    el.querySelectorAll("[data-kgez]").forEach(function(b){
      b.addEventListener("click", function(){ karsGez(y, parseInt(b.dataset.kgez, 10)); });
    });
  });
  document.addEventListener("keydown", karsTus);
  karsTeknik(tekler[0]);
}
function karsTeknik(tek){
  var D = karsDurum; if(!D) return;
  D.tek = tek;
  D.kap.querySelectorAll("[data-ktek]").forEach(function(b){ b.setAttribute("aria-pressed", String(b.dataset.ktek === tek)); });
  var vt = karsVizitleri(D.p, tek);
  ["sol", "sag"].forEach(function(y){
    var sel = D.kap.querySelector('[data-pano="' + y + '"] [data-kvt]');
    sel.innerHTML = vt.map(function(t){ return '<option value="' + esc(t) + '">' + esc(gunAy(t)) + '</option>'; }).join("");
  });
  karsVizit("sol", vt[0]);
  karsVizit("sag", vt[vt.length - 1]);
}
function karsVizit(y, vt){
  var D = karsDurum; if(!D) return;
  var P = D.pano[y], el = D.kap.querySelector('[data-pano="' + y + '"]');
  P.vt = vt; P.i = 0; P.d = [];
  el.querySelector("[data-kvt]").value = vt;
  el.querySelector("[data-kbos]").textContent = "Açılıyor…";
  el.querySelector("[data-kimg]").removeAttribute("src");
  var tek = D.tek;
  teknikDosyalari(D.p, vt, tek).then(function(d){
    if(karsDurum !== D || D.tek !== tek || P.vt !== vt) return;
    P.d = d; P.i = 0; karsCiz(y);
  }).catch(function(err){ el.querySelector("[data-kbos]").textContent = err.message; });
}
function karsCiz(y){
  var D = karsDurum; if(!D) return;
  var P = D.pano[y], el = D.kap.querySelector('[data-pano="' + y + '"]');
  var img = el.querySelector("[data-kimg]"), bos = el.querySelector("[data-kbos]");
  el.querySelector("[data-ksay]").textContent = P.d.length ? (P.i + 1) + " / " + P.d.length : "";
  if(!P.d.length){ img.removeAttribute("src"); img.hidden = true; bos.textContent = "Bu vizitte " + D.tek + " görüntüsü yok."; el.querySelector("[data-kad]").textContent = ""; return; }
  var f = P.d[P.i];
  img.hidden = false; bos.textContent = "";
  img.alt = f.name;
  el.querySelector("[data-kad]").textContent = f.name;
  img.onerror = function(){
    img.onerror = null;
    istek(API + "/files/" + f.id + "?alt=media").then(function(r){
      if(r && r.blob) return r.blob().then(function(b){ img.src = URL.createObjectURL(b); });
    }).catch(function(){});
  };
  img.src = f.thumbnailLink ? f.thumbnailLink.replace(/=s\d+$/, "=s1600") : "";
  if(!f.thumbnailLink) img.onerror();
}
function karsGez(y, adim){
  var D = karsDurum; if(!D) return;
  var hedef = D.esz ? ["sol", "sag"] : [y];
  hedef.forEach(function(k){
    var P = D.pano[k]; if(!P.d.length) return;
    P.i = (P.i + adim + P.d.length) % P.d.length;
    karsCiz(k);
  });
}
function karsTus(e){
  if(!karsDurum) return;
  if(e.target && /^(SELECT|INPUT)$/.test(e.target.tagName) && e.key !== "Escape") return;
  if(e.key === "Escape") karsKapat();
  else if(e.key === "ArrowLeft") karsGez("sol", -1);
  else if(e.key === "ArrowRight") karsGez("sol", 1);
}
function karsKapat(){
  if(!karsDurum) return;
  document.removeEventListener("keydown", karsTus);
  karsDurum.kap.remove();
  karsDurum = null;
}

/* =========================================================
   8e. Ameliyat listesinden gelen arama (adres #ara=AD SOYAD)
   Ad adres çubuğunda kalmaz: okunur okunmaz adres temizlenir.
   ========================================================= */
var bekleyenArama = null;
function aramaAdresiOku(){
  var h = location.hash || "";
  if(h.indexOf("#ara=") !== 0) return;
  try{ bekleyenArama = decodeURIComponent(h.slice(5)).trim(); }catch(e){ bekleyenArama = null; }
  try{ history.replaceState(null, "", location.pathname + location.search); }catch(e){}
}
function bekleyenAramayiUygula(){
  if(!bekleyenArama || !qEl || !VERI.length) return;
  var ad = bekleyenArama; bekleyenArama = null;
  sekmeSec("ara");
  fDoku = null; fTek = null; fTani = null; cipleriKur();
  qEl.value = ad;
  var liste = eslesenler();
  if(liste.length === 1) acik[liste[0].d + "|" + liste[0].h] = true;
  ciz();
  if(liste.length === 1){
    var k = sonucEl.querySelector(".kart");
    if(k && k.scrollIntoView) try{ k.scrollIntoView({ block: "start" }); }catch(e){}
  }
}

var EK_STIL = ".kip{position:fixed;inset:0;z-index:80;background:rgba(14,17,19,.42);display:flex;align-items:flex-start;justify-content:center;padding:calc(28px + env(safe-area-inset-top)) 14px 28px;overflow:auto;animation:belir .14s ease-out}"
  + ".kip-kutu{width:100%;max-width:760px;background:var(--yuzey);border:1px solid var(--cizgi);border-radius:16px;box-shadow:var(--golge-3);padding:18px 18px 16px}"
  + ".kip-bas{display:flex;gap:14px;align-items:flex-start;margin-bottom:12px} .kip-bas>div{flex:1;min-width:0}"
  + ".kip-bas h3{font-family:\"Newsreader\",Georgia,serif;font-weight:500;font-size:23px;letter-spacing:-.012em;margin:0 0 4px}"
  + ".kip-bas .not{margin:0}"
  + ".std-liste{display:flex;flex-direction:column;border:1px solid var(--cizgi);border-radius:var(--yuvarlak);overflow:hidden;max-height:60vh;overflow-y:auto}"
  + ".std-satir{display:grid;grid-template-columns:20px minmax(0,1fr) 16px minmax(0,1.1fr) 38px;gap:10px;align-items:center;padding:9px 12px;border-bottom:1px solid var(--cizgi-ince);font-size:13px;cursor:pointer}"
  + ".std-satir:last-child{border-bottom:none} .std-satir:hover{background:var(--yuzey-2)}"
  + ".std-satir input{width:16px;height:16px;accent-color:var(--vurgu);margin:0}"
  + ".std-eski{color:var(--soluk);text-decoration:line-through;text-decoration-color:var(--cok-soluk);overflow-wrap:anywhere}"
  + ".std-ok{color:var(--cok-soluk);text-align:center} .std-yeni{font-weight:600;color:var(--murekkep);overflow-wrap:anywhere}"
  + ".std-satir.supheli .std-yeni{color:var(--uyari);font-weight:500}"
  + ".std-say{justify-self:end;font-size:12px;color:var(--soluk);background:var(--yuzey-2);border-radius:999px;padding:2px 8px}"
  + ".kip-alt{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:14px} .kip-alt .durum{flex:1;min-width:180px}"
  + ".cip.std-cip{border-style:dashed;border-color:var(--uyari);color:var(--uyari);background:var(--uyari-yumusak)}"
  + ".kars{position:fixed;inset:0;z-index:90;background:#0B0D0F;color:#fff;display:flex;flex-direction:column;animation:belir .16s ease-out}"
  + ".kars-ust{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:calc(12px + env(safe-area-inset-top)) 14px 10px;border-bottom:1px solid rgba(255,255,255,.08)}"
  + ".kars-ad{font-weight:600;font-size:14px;margin-right:4px}"
  + ".kars-cipler{display:flex;gap:6px;flex-wrap:wrap;flex:1}"
  + ".kars-cip{appearance:none;cursor:pointer;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.06);color:#fff;border-radius:999px;padding:4px 11px;font-size:12px;font-weight:600}"
  + ".kars-cip[aria-pressed=\"true\"]{background:#fff;color:#0B0D0F;border-color:#fff}"
  + ".kars-esz{display:flex;align-items:center;gap:6px;font-size:12.5px;opacity:.85;cursor:pointer} .kars-esz input{accent-color:#4FB3B8}"
  + ".kars .dg{background:rgba(255,255,255,.12);border-color:rgba(255,255,255,.2);color:#fff}"
  + ".kars-panolar{flex:1;display:grid;grid-template-columns:1fr 1fr;gap:1px;background:rgba(255,255,255,.08);min-height:0}"
  + ".kars-pano{background:#0B0D0F;display:flex;flex-direction:column;min-height:0}"
  + ".kars-pbas{display:flex;align-items:center;gap:8px;padding:10px 12px}"
  + ".kars-pbas select{width:auto;min-width:130px;background:rgba(255,255,255,.08);color:#fff;border-color:rgba(255,255,255,.18);padding:6px 10px;font-size:13.5px}"
  + ".kars-pbas select option{color:#15181B}"
  + ".kars-sayac{font-size:12.5px;opacity:.7;margin-left:auto}"
  + ".kars-gez{appearance:none;border:none;background:rgba(255,255,255,.1);color:#fff;width:38px;height:34px;border-radius:8px;font-size:18px;cursor:pointer}"
  + ".kars-gez:hover{background:rgba(255,255,255,.2)}"
  + ".kars-resim{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;padding:6px 10px}"
  + ".kars-resim img{max-width:100%;max-height:100%;object-fit:contain;border-radius:8px}"
  + ".kars-resim .not{color:rgba(255,255,255,.6)}"
  + ".kars-dad{font-size:11.5px;opacity:.55;padding:0 12px 10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}"
  + "@media (max-width:760px){.kars-panolar{grid-template-columns:1fr;grid-template-rows:1fr 1fr}.kars-ust{gap:8px}.kars-cipler{order:3;flex-basis:100%}.kars-esz{margin-left:auto}}";
function ekStilKur(){
  if($("ek-stil")) return;
  var st = document.createElement("style");
  st.id = "ek-stil"; st.textContent = EK_STIL;
  document.head.appendChild(st);
}

/* =========================================================
   9. SEKMELER, OLAYLAR, AÇILIŞ
   ========================================================= */
function sekmeSec(hangi){
  var a = hangi === "ara";
  $("tab-ara").setAttribute("aria-selected", String(a));
  $("tab-yeni").setAttribute("aria-selected", String(!a));
  $("panel-ara").hidden = !a;
  $("panel-yeni").hidden = a;
}

function olaylariBagla(){
  qEl = $("q"); sonucEl = $("sonuclar"); sayimEl = $("sayim");
  qEl.addEventListener("input", ciz);
  ekStilKur();
  if(!$("excelaktar")){
    var sag = document.createElement("span"); sag.className = "sag";
    sag.innerHTML = '<button type="button" class="dg dg-mini" id="excelaktar" title="Listelenen hastaları Excel dosyası olarak indir">Excel’e aktar</button>';
    sayimEl.parentNode.appendChild(sag);
  }
  $("excelaktar").addEventListener("click", exceleAktar);
  $("ntani").setAttribute("list", "tanilistesi");
  $("ntani").addEventListener("input", taniOnizle);
  window.addEventListener("hashchange", function(){ aramaAdresiOku(); bekleyenAramayiUygula(); });

  $("tab-ara").addEventListener("click", function(){ sekmeSec("ara"); });
  $("tab-yeni").addEventListener("click", function(){ sekmeSec("yeni"); });

  sonucEl.addEventListener("click", function(e){
    var sx = e.target.closest("[data-silvizit],[data-silteknik],[data-silhasta]");
    if(sx){
      e.stopPropagation(); e.preventDefault();
      var p = kartHastasi(sx); if(!p) return;
      if(sx.hasAttribute("data-silhasta"))
        onayIste(sx, p.h + " — " + p.v.length + " vizitin tamamı silinsin mi?", function(){ return silHasta(p); });
      else if(sx.hasAttribute("data-silvizit"))
        onayIste(sx, gunAy(sx.dataset.silvizit) + " viziti silinsin mi?", function(){ return silVizit(p, sx.dataset.silvizit); });
      else
        onayIste(sx, sx.dataset.silteknik + " klasörü silinsin mi?", function(){ return silTeknik(p, sx.dataset.vt, sx.dataset.silteknik); });
      return;
    }
    if(e.target.closest(".onay")){ e.stopPropagation(); return; }

    var g = e.target.closest("[data-galeri]");
    if(g){ var pg = kartHastasi(g); if(pg) galeriAc(g, pg, g.dataset.vt, g.dataset.galeri); return; }

    var bas = e.target.closest(".kbas");
    if(bas){
      var id = bas.closest(".kart").dataset.id;
      acik[id] = !acik[id]; ciz();
      return;
    }
    var bl = e.target.closest("[data-birlestir]");
    if(bl){
      var pb = kartHastasi(bl); if(!pb) return;
      onayIste(bl, "Klasörler birleştirilsin mi? Görüntüler tek klasöre taşınır, boşalan klasör çöp kutusuna gider.",
               function(){ return hastalariBirlestir(pb); }, "Birleştir", "Birleştiriliyor…");
      return;
    }
    var ka = e.target.closest("[data-karsilastir]");
    if(ka){ var pk = kartHastasi(ka); if(pk) karsilastirAc(pk); return; }
    var ve = e.target.closest("[data-vizitekle]");
    if(ve){ var pv = kartHastasi(ve); if(pv) vizitEkleBaslat(pv); return; }
    var td = e.target.closest("[data-taniduzenle]");
    if(td){ var pt = kartHastasi(td); if(pt) taniDuzenle(td, pt); return; }
    var ad = e.target.closest("[data-adduzenle]");
    if(ad){ var pa = kartHastasi(ad); if(pa) adDuzenle(ad, pa); return; }
  });

  /* yeni kayıt formu */
  formIskeletiKur();
  ["nad", "ntarih", "ntani"].forEach(function(k){
    $(k).addEventListener("input", yolCiz);
  });
  buyukHarfBagla($("nad"), function(){ return !kilitliHasta; });
  buyukHarfBagla($("ntani"));

  var girdi = $("ndosya");
  girdi.addEventListener("change", function(){
    dosyaEkle(girdi.files, hedefTeknik);
    hedefTeknik = null; girdi.value = "";
  });

  $("olustur").addEventListener("click", kayitOlustur);
  $("formkapat").addEventListener("click", formuKapat);
  $("cikti").addEventListener("click", function(e){
    if(e.target.closest("[data-aynivizit]") && sonKayit) vizitEkleBaslat(sonKayit.p, sonKayit.tk);
  });
  document.addEventListener("keydown", function(e){
    if(e.key !== "Escape" || $("panel-yeni").hidden || buyutecDurum) return;
    if($("formsag").querySelector(".onay")){ kapatmaOnayiniKaldir(); return; }
    formuKapat();
  });
  formBasCiz();
  $("iptal").addEventListener("click", function(){ durduruldu = true; $("iptal").disabled = true; });

  $("yenile").addEventListener("click", function(e){
    var b = $("yenile"); b.disabled = true;
    galeriOnbellek = {};
    /* Normal tıklama: hızlı eşitleme. Shift ile tıklama: arşivi baştan oku. */
    var tam = e.shiftKey;
    var is = tam
      ? (durumYaz("Arşivin tamamı okunuyor…", ""),
         dizinKur(function(m){ durumYaz(m, ""); })
           .then(function(n){ cipleriKur(); ciz(); formCiz(); durumYaz(n + " hasta güncel.", "iyi"); }))
      : otoSenk(false);
    is.catch(function(err){ durumYaz(err.message, "kotu"); })
      .then(function(){ b.disabled = false; });
  });

  $("cikis").addEventListener("click", function(){
    try{ sessionStorage.removeItem("arsiv-jeton"); }catch(e){}
    if(jeton && window.google && google.accounts && google.accounts.oauth2)
      try{ google.accounts.oauth2.revoke(jeton); }catch(e){}
    jeton = null; jetonBitis = 0;
    location.reload();
  });
}

/* ---------------- açılış ---------------- */
function kapakDurum(metin, sinif){
  var d = $("kapakdurum");
  d.className = "serit " + (sinif || "bilgi");
  d.textContent = metin;
}

function uygulamayiAc(){
  $("kapak").hidden = true;
  $("uygulama").hidden = false;
  var z = dizinYukle();
  cipleriKur(); ciz(); formCiz();
  bekleyenAramayiUygula();
  if(z){
    durumYaz("Drive kontrol ediliyor…", "");
    setTimeout(function(){ otoSenk(true); }, 400);
    return;
  }
  durumYaz("Arşiv ilk kez okunuyor…", "");
  sonucEl.innerHTML = '<div class="iskelet">'
    + new Array(7).join("x").split("x").map(function(){ return '<div class="isk-satir"></div>'; }).join("")
    + '</div>';
  sayimEl.innerHTML = 'Drive okunuyor…';
  dizinKur(function(m){ durumYaz(m, ""); })
    .then(function(n){ cipleriKur(); ciz(); formCiz(); bekleyenAramayiUygula(); durumYaz(n + " hasta yüklendi.", "iyi"); })
    .catch(function(err){ durumYaz(err.message, "kotu"); });
}

function baslat(){
  aramaAdresiOku();
  clientId = depoOku(AY_CID, null) || (window.ARSIV_CLIENT_ID || null);
  var kayitliJeton = null;
  try{ kayitliJeton = JSON.parse(sessionStorage.getItem("arsiv-jeton") || "null"); }catch(e){}
  if(kayitliJeton && kayitliJeton.b > Date.now() + 60000){ jeton = kayitliJeton.j; jetonBitis = kayitliJeton.b; }

  olaylariBagla();

  if(!clientId){
    $("kimlikalani").hidden = false;
    kapakDurum("Başlamak için Google OAuth Client ID'ni gir.", "bilgi");
  } else {
    $("kimlikdegis").hidden = false;
    kapakDurum("Google hesabınla bağlanman gerekiyor.", "bilgi");
  }

  $("kimlikdegis").addEventListener("click", function(){
    $("kimlikalani").hidden = false;
    $("cid").value = clientId || "";
    $("kimlikdegis").hidden = true;
  });

  $("baglan").addEventListener("click", function(){
    var girilen = $("cid").value.trim();
    if(!$("kimlikalani").hidden){
      if(!/apps\.googleusercontent\.com$/.test(girilen)){
        kapakDurum("Client ID '…apps.googleusercontent.com' ile bitmeli.", "kotu"); return;
      }
      clientId = girilen; depoYaz(AY_CID, clientId);
    }
    if(!clientId){ kapakDurum("Önce Client ID gerekiyor.", "kotu"); return; }
    if(!jetonKur()){ kapakDurum("Google kitaplığı yüklenemedi — sayfayı yenile.", "kotu"); return; }
    kapakDurum("Google penceresi açılıyor…", "bilgi");
    jetonIste(true).then(function(){ uygulamayiAc(); })
      .catch(function(err){ kapakDurum(err.message, "kotu"); });
  });

  /* Client ID varsa sessizce girmeyi dene — daha önce izin verilmişse
     kullanıcıya hiç düğme göstermeden açılır. */
  if(clientId){
    var sayac = 0;
    (function deneKur(){
      if(jetonKur()){
        if(jetonGecerli()){ uygulamayiAc(); return; }
        kapakDurum("Google hesabına bağlanılıyor…", "bilgi");
        var bitti = false;
        var zamanAsimi = setTimeout(function(){
          if(!bitti){ bitti = true; kapakDurum("Devam etmek için Google hesabınla bağlan.", "bilgi"); }
        }, 7000);
        jetonIste(true)
          .then(function(){ if(!bitti){ bitti = true; clearTimeout(zamanAsimi); uygulamayiAc(); } })
          .catch(function(){
            if(!bitti){ bitti = true; clearTimeout(zamanAsimi);
              kapakDurum("Devam etmek için Google hesabınla bağlan.", "bilgi"); }
          });
        return;
      }
      if(sayac++ < 60) setTimeout(deneKur, 150);
      else kapakDurum("Google kitaplığı yüklenemedi — sayfayı yenile.", "kotu");
    })();
  }

  if("serviceWorker" in navigator){
    window.addEventListener("load", function(){ navigator.serviceWorker.register("sw.js").catch(function(){}); });
  }
}

if(document.readyState === "loading") document.addEventListener("DOMContentLoaded", baslat);
else baslat();

})();
