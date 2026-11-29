"use strict";
const el = id => document.getElementById(id);
const fmt = n => n.toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2});
const pages = {
  workbench:["Workbench","WORKBENCH","Summarize the available data and suggest what to check next."],
  strategy:["Strategy","STRATEGY STUDIO","Explain the current rules and backtest assumptions."],
  trading:["Trading","EXECUTION JOURNAL","Review these executions and explain any discrepancies."],
  review:["Review","PERFORMANCE REVIEW","Which securities contributed to profit, and what are the limits of this sample?"]
};
let trades = [], groups = [], daily = new Map(), filename = "", revision = 0;
const englishNames=new Map(Object.entries({
  "中信证券":"CITIC Securities","科大讯飞":"iFLYTEK","四川黄金":"Sichuan Gold",
  "百洋股份":"Baiyang Investment Group","掌阅科技":"iReader Technology","大晟文化":"Dasheng Culture"
}));
function tradeCsv(text){
  const rows=[];
  let row=[],value="",quoted=false;
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(c==='"'){
      if(quoted && text[i+1]==='"'){value+='"';i++;}
      else quoted=!quoted;
    }else if(!quoted && c===','){row.push(value.trim());value="";}
    else if(!quoted && (c==='\n'||c==='\r')){
      if(c==='\r' && text[i+1]==='\n')i++;
      row.push(value.trim());if(row.some(Boolean))rows.push(row);row=[];value="";
    }else value+=c;
  }
  if(quoted)throw Error("Unclosed quotation mark in trade CSV.");
  row.push(value.trim());if(row.some(Boolean))rows.push(row);
  const headers=rows.shift() || [];
  const columns=[["Trade Date","成交日期"],["Trade Time","成交时间"],["Security Code","证券代码"],
    ["Security Name","证券名称"],["Side","买卖方向"],["Execution Price","成交价格"],
    ["Executed Quantity","成交数量"],["Trade Amount","成交金额"]].map(names=>headers.findIndex(h=>names.includes(h)));
  if(columns.includes(-1))throw Error("Missing required trade CSV columns.");
  return {format:"trade_records_v1",trades:rows.map((r,i)=>{
    const [date,time,code,name,side,price,qty,amount]=columns.map(j=>r[j]);
    const match=/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(date);
    if(!match || r.length!==headers.length)throw Error("Invalid CSV row "+(i+2)+".");
    return {datetime:match[1]+"-"+match[2].padStart(2,"0")+"-"+match[3].padStart(2,"0")+"T"+time.padStart(8,"0"),
      code,name,side,price:price.replaceAll(",",""),quantity:Number(qty.replaceAll(",","")),amount:amount.replaceAll(",","")};
  })};
}
function readTrades(doc) {
  if (doc?.format !== "trade_records_v1" || !Array.isArray(doc.trades)) throw Error("Choose a trade_records_v1 trade file.");
  return doc.trades.map((t,i)=>{
    const side=({"买入":"Buy","卖出":"Sell",buy:"Buy",sell:"Sell",Buy:"Buy",Sell:"Sell"})[t?.side];
    if (!t || typeof t.name !== "string" || !t.name.trim() ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(t.datetime) ||
        !Number.isFinite(Date.parse(t.datetime)) || !["Buy","Sell"].includes(side) ||
        !Number.isSafeInteger(t.quantity) || t.quantity<=0 ||
        ![t.price,t.amount].every(v=>["string","number"].includes(typeof v) && Number.isFinite(+v) && +v>0))
      throw Error("Record "+(i+1)+" has invalid fields.");
    return {...t,side,name:englishNames.get(t.name) || t.name};
  }).sort((a,b)=>a.datetime.localeCompare(b.datetime));
}
function summarize(records) {
  const symbols = new Map(), days = new Map();
  for (const t of records) {
    const date = t.datetime.slice(0,10);
    const day = days.get(date) || {buy:0,sell:0,count:0};
    day[t.side==="Buy"?"buy":"sell"] += +t.amount;
    day.count++;
    days.set(date,day);
    const g = symbols.get(t.name) || {name:t.name, lots:[],profit:0,turnover:0,matched:0,unmatched:0};
    symbols.set(t.name,g);
    g.turnover += +t.amount;
    const unit = Number(t.amount)/t.quantity;
    if (t.side==="Buy") g.lots.push({unit,qty:t.quantity});
    else {
      let left=t.quantity;
      while(left && g.lots.length) {
        const lot=g.lots[0], qty=Math.min(left,lot.qty);
        g.profit += qty*(unit-lot.unit);
        g.matched += qty;
        left-=qty;
        lot.qty-=qty;
        if (!lot.qty) g.lots.shift();
      }
      g.unmatched+=left;
    }
  }
  return {groups:[...symbols.values()], daily:days};
}
function useFile(doc,name) {
  const parsed=readTrades(doc), summary=summarize(parsed);
  trades=parsed; groups=summary.groups; daily=summary.daily; filename=name;
  el("symbol").replaceChildren(new Option("All securities",""),...groups.map(g=>new Option(g.name,g.name)));
  el("side").value="";
  const months=[...new Set([...daily.keys()].map(date=>date.slice(0,7)))].reverse();
  el("month").replaceChildren(...months.map(m=>new Option(m,m)));
  el("status").hidden=true;
  render();
}
let newestFirst=true;
function ledger() {
  const visible=trades.filter(t=>(!el("symbol").value || t.name===el("symbol").value) && (!el("side").value || t.side===el("side").value));
  el("count").textContent="Showing "+visible.length+" / "+trades.length+" trades";
  if(newestFirst)visible.reverse();
  el("rows").replaceChildren(...visible.map(t=>{
    const row=document.createElement("tr");
    for(const v of [t.datetime.replace("T"," "),t.name,t.side,t.quantity,t.price,t.amount]) row.insertCell().textContent=v;
    return row;
  }));
}
function performance() {
  const key=el("rank").value;
  const ordered=groups.slice().sort((a,b)=>b[key]-a[key]);
  const max=ordered.reduce((v,g)=>Math.max(v,Math.abs(g[key])),0);
  el("total").textContent="Matched gross profit  ¥"+fmt(groups.reduce((v,g)=>v+g.profit,0));
  el("ranks").replaceChildren(...ordered.map(g=>{
    const line=document.createElement("article"), bar=document.createElement("i"), desc=document.createElement("small");
    line.className="rank-row";
    line.append(g.name+"  "+(key==="profit" && !g.matched?"No matched sales":"¥"+fmt(g[key])));
    desc.textContent="Matched: "+g.matched+" shares · Open: "+g.lots.reduce((v,l)=>v+l.qty,0)+" shares · Unmatched sales: "+g.unmatched+" shares";
    bar.style.setProperty("--width",(max?100*Math.abs(g[key])/max:0)+"%");
    bar.style.background=g[key]<0?"var(--pink)":"var(--violet)";
    line.append(desc,bar);
    return line;
  }));
}
function calendar() {
  const month=el("month").value, grid=el("days");
  grid.replaceChildren();
  el("day-detail").textContent=month?"Select a trading day to inspect its cash flow.":"No trade dates available.";
  if (!month) return;
  for(const w of ["Mon","Tue","Wed","Thu","Fri","Sat","Sun"]) {
    const label=document.createElement("span"); label.textContent=w; grid.append(label);
  }
  const [year,m]=month.split("-").map(Number);
  const offset=(new Date(year,m-1,1).getDay()+6)%7;
  for(let i=0;i<offset;i++) grid.append(document.createElement("span"));
  for(let d=1;d<=new Date(year,m,0).getDate();d++) {
    const date=month+"-"+String(d).padStart(2,"0"), day=daily.get(date), btn=document.createElement("button");
    btn.disabled=!day;
    btn.textContent=day?d+" · "+day.count+" trades":String(d);
    btn.onclick=()=>{
      grid.querySelector("[aria-pressed=true]")?.setAttribute("aria-pressed","false");
      btn.setAttribute("aria-pressed","true");
      el("day-detail").textContent=date+"  Buy ¥"+fmt(day.buy)+"  Sell ¥"+fmt(day.sell)+"  Net inflow ¥"+fmt(day.sell-day.buy)+" (before fees and taxes)";
    };
    grid.append(btn);
  }
}
function render() {
  const route=activePage();
  const [title,kicker]=pages[route];
  for(const [id,owner] of Object.entries({workbench:"workbench",strategy:"strategy",ledger:"trading",sim:"trading",performance:"review",calendar:"review"}))
    el(id).hidden=owner!==route;
  for(const link of document.querySelectorAll("[data-page]")) {
    if(link.dataset.page===route) link.setAttribute("aria-current","page");
    else link.removeAttribute("aria-current");
  }
  el("title").textContent=title; el("kicker").textContent=kicker;
  el("source").textContent=filename?filename+" · "+trades.length+" trades":"";
  if(route==="trading") {ledger(); renderFills();}
  if(route==="review") {performance(); calendar();}
  document.body.classList.toggle("dashboard",route==="workbench");
  if(route==="workbench") renderDesk(); else stopReplay();
  renderAssistant();

}
async function load(file) {
  const ticket=++revision;
  try {
    const text=(await file.text()).replace(/^\uFEFF/,"");
    const doc=file.name.toLowerCase().endsWith(".csv")?tradeCsv(text):JSON.parse(text);
    if(ticket!==revision)return;
    if(doc?.format==="neon_strategy_v1"){
      if(busy)throw Error("Wait for the current strategy task to finish before importing.");
      importRuleFile(doc);
      el("status").hidden=true;
      location.hash="strategy";
    }else useFile(doc,file.name);
  } catch(error) {
    if(ticket===revision) {el("status").hidden=false;el("status").textContent=error.message;}
  }
}
for (const id of ["file", "strategy-file"]) {
  el(id).addEventListener("change", event => {
    const selected = event.target.files[0];
    if (selected) el(id + "-name").textContent = selected.name;
  });
}
el("clear-records").onclick=()=>{
  revision++;
  el("file-name").textContent="No file selected";
  el("file").value="";
  newestFirst=true;
  el("sort-time").textContent="Time ↓";
  el("rows").closest("table").querySelector("th").setAttribute("aria-sort","descending");
  useFile({format:"trade_records_v1",trades:[]},"");
};
el("file").onchange=e=>{const file=e.target.files[0];if(file)load(file);e.target.value="";};
el("symbol").onchange=el("side").onchange=ledger;
el("rank").onchange=performance;
el("month").onchange=calendar;
el("sort-time").onclick=()=>{
  newestFirst=!newestFirst;
  el("sort-time").textContent=newestFirst?"Time ↓":"Time ↑";
  el("rows").closest("table").querySelector("th").setAttribute("aria-sort",newestFirst?"descending":"ascending");
  ledger();
};
window.addEventListener("hashchange",render);
function clock(){el("clock").textContent=new Date().toLocaleTimeString("en-US",{hour12:false});}
clock();setInterval(clock,1000);

function activePage(){
  const key=location.hash.slice(1);
  return Object.hasOwn(pages,key)?key:"workbench";
}
const strategyKey="neon.studio.v2";
try {
  localStorage.removeItem("neon.studio.v1");
  localStorage.removeItem("neon.personal.workspace.v1");
} catch {}
let study={draft:"",plan:null}, replay=null, busy=false;
try {const saved=JSON.parse(localStorage.getItem(strategyKey));if(typeof saved?.draft==="string") study=saved;} catch {}
const conversations=new Map(), waiting=new Set();
function saveStudy(){
  try{localStorage.setItem(strategyKey,JSON.stringify(study));}
  catch{el("strategy-status").textContent="Browser storage is unavailable. This draft is available for this session only.";}
}
let cursor=0, timer=null, displayedRun=null, rangeDays=0, logType="signals";
const direction=n=>n>0?"Long":n<0?"Short":"Flat";
const actionNames={open_long:"Open long",open_short:"Open short",close_long:"Close long",close_short:"Close short",reverse_long:"Reverse to long",reverse_short:"Reverse to short"};
function stopReplay(){clearInterval(timer);timer=null;el("play").textContent="Play";}
function rows(id,values){
  el(id).replaceChildren(...values.map(fields=>{
    const row=document.createElement("tr");
    for(const field of fields)row.insertCell().textContent=field;
    return row;
  }));
}
function drawEquity(){
  const canvas=el("equity"), w=canvas.clientWidth,h=canvas.clientHeight;
  if(!w || !h)return;
  const ratio=window.devicePixelRatio || 1;
  canvas.width=w*ratio;canvas.height=h*ratio;
  const ctx=canvas.getContext("2d");ctx.scale(ratio,ratio);
  if(!replay)return;
  const days=rangeDays;
  const end=Date.parse(replay.bars[cursor].datetime);
  const points=replay.equity_curve.slice(0,cursor+1).filter(p=>!days || Date.parse(p.datetime)>=end-days*86400000);
  const low=points.reduce((v,p)=>Math.min(v,p.return_pct),0),high=points.reduce((v,p)=>Math.max(v,p.return_pct),0);
  const span=high-low || 1;
  const left=55,right=w-15,top=14,bottom=h-26;
  const padding=span*.08;
  const x=i=>left+i*(right-left)/Math.max(1,points.length-1);
  const y=v=>top+(high+padding-v)*(bottom-top)/(high-low+2*padding);
  ctx.font="11px "+getComputedStyle(canvas).fontFamily;
  ctx.fillStyle="#b8abc6";ctx.strokeStyle="#30263d";ctx.lineWidth=1;
  for(let i=0;i<5;i++){
    const value=high+padding-i*(high-low+2*padding)/4, gy=y(value);
    ctx.beginPath();ctx.moveTo(left,gy);ctx.lineTo(right,gy);ctx.stroke();
    ctx.textAlign="right";ctx.fillText(value.toFixed(1)+"%",left-6,gy+3);
  }
  const ticks=Math.min(points.length,w<480?3:6);
  for(let i=0;i<ticks;i++){
    const index=Math.round(i*(points.length-1)/Math.max(1,ticks-1)),gx=x(index);
    ctx.beginPath();ctx.moveTo(gx,top);ctx.lineTo(gx,bottom);ctx.stroke();
    ctx.textAlign=i===0?"left":i===ticks-1?"right":"center";
    ctx.fillText(points[index].datetime.slice(5,10),gx,bottom+16);
  }
  const line=new Path2D();
  points.forEach((p,i)=>i?line.lineTo(x(i),y(p.return_pct)):line.moveTo(x(i),y(p.return_pct)));
  const fill=new Path2D(line),last=points.length-1;
  fill.lineTo(x(last),bottom);fill.lineTo(left,bottom);fill.closePath();
  const tint=ctx.createLinearGradient(0,top,0,bottom);tint.addColorStop(0,"#ac71ff55");tint.addColorStop(1,"#ac71ff05");
  ctx.fillStyle=tint;ctx.fill(fill);ctx.strokeStyle="#c399ff";ctx.lineWidth=3.5;
  ctx.lineJoin="round";ctx.lineCap="round";ctx.shadowColor="#ab70ff";ctx.shadowBlur=10;ctx.stroke(line);
  ctx.beginPath();ctx.arc(x(last),y(points[last].return_pct),3,0,2*Math.PI);ctx.fillStyle="#e5cfff";ctx.fill();

}
function renderDesk(){
  if(displayedRun!==replay){stopReplay();displayedRun=replay;cursor=replay?replay.bars.length-1:0;}
  const bar=replay?.bars[cursor],p=replay?.equity_curve[cursor],mark=p?.strategies.custom;
  const cards=[["Portfolio Equity",p?"¥"+fmt(p.equity):"—"],["Total Return",p?fmt(p.return_pct)+"%":"—"],["Max Drawdown",p?fmt(p.max_drawdown_pct)+"%":"—"],["Strategy Exposure",mark?[1,-1,0].map(n=>Number(mark.position===n)).join(" / "):"—"]];
  el("overview-cards").replaceChildren(...cards.map(([label,value],i)=>{
    const card=document.createElement("article"),caption=document.createElement("small"),number=document.createElement("strong");
    card.className="metric";caption.textContent=label;number.textContent=value;const note=document.createElement("span");note.className="metric-note";
    note.textContent=["Simulated portfolio","At replay cursor","From peak equity","Long / short / flat"][i];
    if(p && (i===1 || i===2))number.className=(i===1?p.return_pct:-Math.abs(p.max_drawdown_pct))<0?"desk-loss":"desk-gain";
    card.append(caption,number,note);return card;
  }));
  for(const id of ["play","step","speed","cursor","rewind"])el(id).disabled=!replay;
  el("chart-empty").hidden=!!replay;
  el("instrument").textContent=replay?.summary.symbol || "—";
  el("quote").textContent=bar?fmt(bar.close):"—";
  el("asof").textContent=bar?"Cumulative return · "+bar.datetime:"Cumulative return";
  el("date-range").textContent=replay?replay.summary.start.slice(0,10)+" – "+replay.summary.end.slice(0,10):"—";
  el("strategy-count").textContent=mark?"1 strategy":"0 strategies";
  for(const button of el("chart-period").children)button.disabled=!replay;
  el("stamp").textContent=bar?.datetime || "—";
  el("progress").textContent=bar?(cursor+1)+" / "+replay.bars.length:"—";
  el("replay-source").textContent=replay?.source || "—";
  el("cursor").max=replay?replay.bars.length-1:0;el("cursor").value=cursor;
  rows("positions",mark?[[study.plan.name,direction(mark.position),direction(mark.target),mark.entry_price??"—",fmt(mark.unrealized_pnl),fmt(mark.return_pct)+"%",mark.last_signal?.datetime || "—"]]:[]);
  const events=replay?replay[logType].filter(e=>e.datetime<=bar.datetime).slice(-12).reverse():[];
  rows("events",events.map(e=>[e.executed_at || e.datetime,study.plan.name,actionNames[e.action] || e.action,e.price]));
  drawEquity();
}
el("cursor").oninput=e=>{stopReplay();cursor=Number(e.target.value);renderDesk();};
el("step").onclick=()=>{stopReplay();cursor=Math.min(cursor+1,replay.bars.length-1);renderDesk();};
el("play").onclick=()=>{
  if(timer){stopReplay();return;}
  if(cursor===replay.bars.length-1)cursor=0;
  el("play").textContent="Pause";renderDesk();
  timer=setInterval(()=>{cursor=Math.min(cursor+Number(el("speed").value),replay.bars.length-1);renderDesk();if(cursor===replay.bars.length-1)stopReplay();},450);
};
el("rewind").onclick=()=>{stopReplay();cursor=0;renderDesk();};
for(const button of el("chart-period").children)button.onclick=()=>{
  rangeDays=Number(button.dataset.range);
  for(const item of el("chart-period").children)item.setAttribute("aria-pressed",String(item===button));
  drawEquity();
};
for(const button of el("event-type").children)button.onclick=()=>{
  logType=button.dataset.log;
  for(const item of el("event-type").children)item.setAttribute("aria-pressed",String(item===button));
  el("log-title").textContent=logType==="fills"?"Simulated Fills":"Recent Signals";
  renderDesk();
};
new ResizeObserver(drawEquity).observe(el("equity"));
function renderFills(){
  const fills=replay?.fills || [];
  el("sim-note").textContent=replay?study.plan.name+" · "+replay.summary.symbol+" · "+fills.length+" simulated fills":"Run a backtest to see simulated fills here.";
  el("sim-body").replaceChildren(...fills.slice().reverse().map(f=>{
    const row=document.createElement("tr");
    for(const value of [f.executed_at || f.datetime,f.side==="buy"?"Buy":f.side==="sell"?"Sell":f.side,f.quantity,f.price])row.insertCell().textContent=value;
    return row;
  }));
}
async function post(path,data){
  const r=await fetch(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data)});
  const result=await r.json();
  if(!r.ok)throw Error(result.error || "Request failed");
  return result;
}
function updateStudio(){
  el("draft").disabled=el("strategy-file").disabled=el("parse").disabled=busy;
  el("clear-strategy").disabled=busy;
  el("run").disabled=busy || !study.plan;
  el("rule-details").hidden=!study.plan;
  el("rules").textContent=study.plan?study.plan.name+"\n"+JSON.stringify(study.plan.rules,null,2):"";
  const s=replay?.summary;
  el("run-result").textContent=s?s.symbol+" · "+s.bar_count+" historical bars · Simulated return "+fmt(s.return_pct)+"% · Max Drawdown "+fmt(s.max_drawdown_pct)+"%":"";
}
function editDraft(value){
  study={draft:value,plan:null};replay=null;saveStudy();updateStudio();
}
el("clear-strategy").onclick=()=>{
  stopReplay();
  el("draft").value="";
  editDraft("");
  el("strategy-file").value="";
  el("strategy-file-name").textContent="No file selected";
  el("rule-details").open=false;
  el("strategy-status").textContent="Strategy cleared.";
  render();
};
el("draft").value=study.draft;
el("draft").oninput=e=>editDraft(e.target.value);
function importRuleFile(doc){
  const plan=doc.plan;
  const operand=v=>typeof v==="number"?Number.isFinite(v)&&Math.abs(v)<=1e15:
    v && ["value","sma","highest","lowest"].includes(v.kind) &&
    ["open","close","high","low","volume","open_interest"].includes(v.field) &&
    Number.isInteger(v.period)&&v.period>=1&&v.period<=250&&(v.kind!=="value"||v.period===1) &&
    Number.isInteger(v.lag)&&v.lag>=0&&v.lag<=250;
  if(typeof plan?.name!=="string" || !plan.name.trim() || plan.name.trim().length>120 ||
     plan.issue!=="" || !Array.isArray(plan.rules) || !plan.rules.length || plan.rules.length>16 ||
     !plan.rules.every(r=>r && [-1,0,1].includes(r.target) && Array.isArray(r.conditions) &&
       r.conditions.length>=1 && r.conditions.length<=8 && r.conditions.every(c=>c &&
       ["<","<=",">",">=","=="].includes(c.op) && operand(c.left) && operand(c.right))))
    throw Error("Invalid target or condition in the strategy JSON.");
  study={draft:typeof doc.description==="string" && doc.description.trim()?doc.description:plan.name,plan};
  replay=null;
  el("draft").value=study.draft;
  el("rule-details").open=true;
  el("strategy-status").textContent="Rules imported. Ready to backtest.";
  saveStudy();updateStudio();
}
el("strategy-file").onchange=async e=>{
  const input=e.target,f=input.files[0];if(!f)return;
  try{
    if(f.size>48000)throw Error("File is too large.");
    const value=(await f.text()).replace(/^\uFEFF/,"");
    if(!value.trim()||value.length>12000)throw Error("Strategy files must contain 1 to 12,000 characters.");
    if(f.name.toLowerCase().endsWith(".json")){
      const doc=JSON.parse(value);
      if(doc?.format==="neon_strategy_v1"){importRuleFile(doc);return;}
      if(doc?.format==="trade_records_v1")throw Error("Import this trade history file on the Trading page.");
    }
    el("draft").value=value;editDraft(value);
    el("strategy-status").textContent="Strategy text loaded. Select Parse with OpenAI to continue.";
  }catch(error){el("strategy-status").textContent=error.message;}
  finally{input.value="";}
};
async function research(action){
  if(busy)return;
  if(!study.draft.trim()){el("strategy-status").textContent="Enter your strategy rules first.";return;}
  busy=true;updateStudio();el("strategy-status").textContent=action==="parse"?"Contacting OpenAI…":"Running backtest…";
  try{
    if(action==="parse"){
      const plan=await post("/api/strategy/parse",{source:study.draft});
      study.plan=plan;replay=null;saveStudy();el("rule-details").open=true;
    }else replay=await post("/api/strategy/run",{plan:study.plan});
    el("strategy-status").textContent=action==="parse"?"Review the rules below before running the backtest.":"Backtest complete.";
  }catch(error){el("strategy-status").textContent=error.message;}
  finally{busy=false;updateStudio();render();}
}
el("parse").onclick=()=>research("parse");
el("run").onclick=()=>research("run");

function contextFor(page){
  const coverage={file:filename,records:trades.length,symbols:groups.length,days:daily.size};
  if(page==="workbench")return {...coverage,strategy:study.plan?.name || null,replay:replay?.summary || null};
  if(page==="strategy")return {draft:study.draft,rules:study.plan,replay:replay?.summary || null};
  if(page==="trading"){
    const matching=trades.filter(t=>(!el("symbol").value || t.name===el("symbol").value)&&(!el("side").value || t.side===el("side").value));
    return {...coverage,selectedSymbol:el("symbol").value,selectedSide:el("side").value,matched:matching.length,
      latestHistorical:matching.slice(-20),simulation:replay?.summary || null,latestSimulated:replay?.fills.slice(-10) || []};
  }
  const ranked=groups.slice().sort((a,b)=>b.profit-a.profit);
  return {...coverage,method:"FIFO, before fees",grossProfit:groups.reduce((v,g)=>v+g.profit,0),
    top20:ranked.slice(0,20).map(({name,matched,profit,unmatched})=>({name,matched,profit,unmatched})),
    month:el("month").value,activity:[...daily].filter(([date])=>date.startsWith(el("month").value))};
}
function renderAssistant(){
  const page=activePage(), item=conversations.get(page);
  el("assistant-title").textContent=pages[page][0]+" Assistant";
  el("question").placeholder=pages[page][2];el("question").value=item?.question || "";
  el("answer").textContent=item?.answer || "";el("ask").disabled=waiting.has(page);
}
el("question").oninput=e=>{
  const page=activePage();conversations.set(page,{...conversations.get(page),question:e.target.value});
};
el("ask-form").onsubmit=async e=>{
  e.preventDefault();
  const page=activePage(), question=el("question").value.trim() || pages[page][2];
  if(waiting.has(page))return;
  const item={question,answer:"Preparing analysis…"};conversations.set(page,item);waiting.add(page);renderAssistant();
  try{const result=await post("/api/assistant",{module:page,question,context:contextFor(page)});item.answer=result.answer;}
  catch(error){item.answer=error.message;}
  finally{conversations.set(page,item);waiting.delete(page);if(activePage()===page)renderAssistant();}
};
updateStudio();useFile({format:"trade_records_v1",trades:[]},"");
