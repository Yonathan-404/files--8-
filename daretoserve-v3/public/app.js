// public/app.js — shared client for all pages
const LOGO='https://www.bankofabyssinia.com/wp-content/uploads/2020/09/Asset-1@4x.png';
const API='/api'; // Express server routes

function $(id){return document.getElementById(id);}
function el(tag,cls,html){var e=document.createElement(tag);if(cls)e.className=cls;if(html!=null)e.innerHTML=html;return e;}
function fmt(n){return Number(n||0).toLocaleString();}
function fmtETB(n){n=Number(n||0);if(n>=1e9)return (n/1e9).toFixed(2)+'B';if(n>=1e6)return (n/1e6).toFixed(1)+'M';if(n>=1e3)return (n/1e3).toFixed(0)+'K';return fmt(n);}
function pct(a,b){return b>0?(a/b*100):0;}
function toast(msg,type){var t=$('toast');if(!t){t=el('div');t.id='toast';document.body.appendChild(t);}t.className=(type==='err'?'err':'ok');t.textContent=msg;t.classList.add('show');setTimeout(function(){t.classList.remove('show');},3000);}

// ---- session ----
function saveSession(s){localStorage.setItem('boa_session',JSON.stringify(s));}
function getSession(){try{return JSON.parse(localStorage.getItem('boa_session')||'null');}catch(e){return null;}}
function logout(){localStorage.removeItem('boa_session');location.href='index.html';}
function requireRole(role){var s=getSession();if(!s||(role&&s.role!==role)){location.href='index.html';return null;}return s;}

// ---- api ----
async function api(action,opts){
  opts=opts||{};var s=getSession();
  var headers={'Content-Type':'application/json'};
  if(s&&s.token)headers['Authorization']='Bearer '+s.token;
  var url=API+'/data?action='+action+(opts.qs?('&'+opts.qs):'');
  var res=await fetch(url,{method:opts.method||'GET',headers:headers,body:opts.body?JSON.stringify(opts.body):undefined});
  var data=await res.json();
  if(!res.ok)throw new Error(data.error||('HTTP '+res.status));
  return data;
}
async function login(role,scopeId,password){
  var res=await fetch(API+'/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({role:role,scopeId:scopeId,password:password})});
  var data=await res.json();
  if(!res.ok)throw new Error(data.error||'Login failed');
  return data;
}

// ---- shared header ----
function renderHeader(roleLabel,roleIcon){
  var s=getSession();
  return '<header class="hdr"><div class="hdr-l">'
    +'<div class="logo"><img src="'+LOGO+'" alt="BoA" onerror="this.parentNode.innerHTML=\'<span>አ</span>\'"></div>'
    +'<div><div class="bname">Dare to <em>Serve</em></div><div class="bsub">Campaign Command Center</div></div></div>'
    +'<div class="hdr-r"><span class="rolechip"><i class="'+roleIcon+'"></i> '+roleLabel+(s&&s.name?(' · '+s.name):'')+'</span>'
    +'<button class="btn bo bsm" onclick="logout()"><i class="fas fa-right-from-bracket"></i> Logout</button></div></header>';
}
// phase helper
function currentPhase(campaign){
  if(!campaign||!campaign.phases)return null;
  var today=new Date().toISOString().slice(0,10);
  for(var i=0;i<campaign.phases.length;i++){var p=campaign.phases[i];if(today>=p.start&&today<=p.end)return p;}
  return null;
}
function daysLeft(campaign){
  if(!campaign)return '—';
  var end=new Date(campaign.endDate),now=new Date();
  var d=Math.ceil((end-now)/86400000);return d>0?d:0;
}
function scoreBadge(s){if(s>=90)return '<span class="bdg bx">Excellent</span>';if(s>=60)return '<span class="bdg bf">On Track</span>';if(s>=30)return '<span class="bdg bf">Building</span>';return '<span class="bdg bl">Needs Push</span>';}
function rankCls(i){return i===0?'r1':i===1?'r2':i===2?'r3':'rn';}
// Pace label: compares actual progress to where the plan says you should be today
function paceTag(pace){if(pace>=100)return '<span class="bdg bx">ahead</span>';if(pace>=80)return '<span class="bdg bf">on track</span>';return '<span class="bdg bl">behind</span>';}

/* ===== REPORT EXPORT (Excel + PDF) ===== */
// Lazy-load a script from CDN once
function loadScript(src){return new Promise(function(res,rej){if(document.querySelector('script[src="'+src+'"]'))return res();var s=document.createElement('script');s.src=src;s.onload=res;s.onerror=function(){rej(new Error('Failed to load '+src));};document.head.appendChild(s);});}
var SHEETJS='https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
var JSPDF='https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js';
var JSPDF_AT='https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/3.8.2/jspdf.plugin.autotable.min.js';

// Build a 2D array (rows) from a report object {title, period, week, day, kpis, totals, trend}
function reportToRows(r){
  var label=r.period==='weekly'?('Week '+r.week):(r.period==='daily'?('Day '+(r.day||'')):'Whole Campaign');
  var rows=[];
  rows.push([(r.campaignName||'Dare to Serve')+' — '+r.title]);
  rows.push([r.period.charAt(0).toUpperCase()+r.period.slice(1)+' Report · '+label]);
  rows.push(['Generated',new Date().toLocaleString()]);
  rows.push([]);
  // Summary totals
  rows.push(['KPI','Total']);
  r.kpis.forEach(function(k){rows.push([k.name,r.totals[k.key]||0]);});
  rows.push([]);
  // Daily trend
  if(r.trend&&r.trend.length){
    rows.push(['Date'].concat(r.kpis.map(function(k){return k.name;})));
    r.trend.forEach(function(t){rows.push([t.date].concat(r.kpis.map(function(k){return t.totals[k.key]||0;})));});
  }
  return {rows:rows,label:label};
}
function fileBase(r){return ('DareToServe_'+r.title+'_'+r.period+(r.period==='weekly'?('_W'+r.week):(r.period==='daily'?('_'+(r.day||'')):''))).replace(/[^A-Za-z0-9_]+/g,'_');}

async function exportReportExcel(r){
  try{
    await loadScript(SHEETJS);
    var built=reportToRows(r);
    var ws=XLSX.utils.aoa_to_sheet(built.rows);
    ws['!cols']=[{wch:34}].concat(r.kpis.map(function(){return {wch:16};}));
    var wb=XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb,ws,'Report');
    XLSX.writeFile(wb,fileBase(r)+'.xlsx');
    toast('Excel downloaded ✓');
  }catch(e){toast('Excel export failed: '+e.message,'err');}
}
async function exportReportPDF(r){
  try{
    await loadScript(JSPDF);await loadScript(JSPDF_AT);
    if(!window.jspdf||!window.jspdf.jsPDF)throw new Error('PDF library not loaded (check internet connection)');
    var jsPDF=window.jspdf.jsPDF;var doc=new jsPDF();
    var built=reportToRows(r);var label=built.label;
    var hasAuto=typeof doc.autoTable==='function';
    doc.setFillColor(10,35,66);doc.rect(0,0,210,26,'F');
    doc.setTextColor(245,168,0);doc.setFontSize(15);doc.setFont(undefined,'bold');
    doc.text('Dare to Serve',14,12);
    doc.setTextColor(255,255,255);doc.setFontSize(10);doc.setFont(undefined,'normal');
    doc.text((r.campaignName||'Bank of Abyssinia')+' — '+r.title,14,19);
    doc.setTextColor(10,35,66);doc.setFontSize(12);doc.setFont(undefined,'bold');
    doc.text(r.period.charAt(0).toUpperCase()+r.period.slice(1)+' Report · '+label,14,36);
    doc.setFontSize(8);doc.setFont(undefined,'normal');doc.setTextColor(110,120,140);
    doc.text('Generated '+new Date().toLocaleString(),14,42);
    if(hasAuto){
      doc.autoTable({startY:48,head:[['KPI','Total']],body:r.kpis.map(function(k){var v=r.totals[k.key]||0;return [k.name,(k.unit==='ETB'?'ETB '+Number(v).toLocaleString():Number(v).toLocaleString())];}),headStyles:{fillColor:[10,35,66]},styles:{fontSize:9}});
      if(r.trend&&r.trend.length){doc.autoTable({startY:doc.lastAutoTable.finalY+8,head:[['Date'].concat(r.kpis.map(function(k){return k.name.replace(/ \(ETB\)/,'').replace(/ \(>1,000 Birr\)/,'');}))],body:r.trend.map(function(t){return [t.date].concat(r.kpis.map(function(k){var v=t.totals[k.key]||0;return Number(v).toLocaleString();}));}),headStyles:{fillColor:[27,58,107]},styles:{fontSize:7.5}});}
    } else {
      // fallback: plain text layout if autoTable plugin failed to load
      var y=52;doc.setTextColor(10,35,66);doc.setFontSize(10);doc.setFont(undefined,'bold');doc.text('Summary',14,y);y+=7;doc.setFont(undefined,'normal');doc.setFontSize(9);
      r.kpis.forEach(function(k){var v=r.totals[k.key]||0;doc.text(k.name+': '+(k.unit==='ETB'?'ETB '+Number(v).toLocaleString():Number(v).toLocaleString()),14,y);y+=6;});
    }
    doc.save(fileBase(r)+'.pdf');
    toast('PDF downloaded ✓');
  }catch(e){toast('PDF export failed: '+e.message,'err');}
}
