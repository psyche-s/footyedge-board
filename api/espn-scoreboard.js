// A previously captured ESPN-derived fixture snapshot is a labelled FALLBACK,
// never a fresh/live scoreboard or proof of confirmed lineups, results or odds.
const VERIFIED_CLUB_LEAGUES=new Map([[750,"jpn.1"],[700,"eng.1"],[3914,"eng.2"],[3946,"tur.1"],[21231,"ksa.1"],[740,"esp.1"],[730,"ita.1"],[720,"ger.1"],[710,"fra.1"],[725,"ned.1"],[715,"por.1"],[770,"usa.1"],[775,"uefa.champions"],[776,"uefa.europa"],[20296,"uefa.europa.conf"],[2310,"uefa.europa.conf"]]);
function cachedEvent(row){
  const fid=row?.fixture, league=row?.league, teams=row?.teams;
  if(!fid?.id||!fid.date||!teams?.home?.name||!teams?.away?.name)return null;
  const id=Number(league?.id),leagueCode=VERIFIED_CLUB_LEAGUES.get(id);
  const label=String(league?.name||"");
  if(!leagueCode||!label||label==="Soccer"||/women|female/i.test(label))return null;
  const state=String(fid.status?.short||"NS"),done=["FT","AET","PEN"].includes(state);
  const compTeam=(t,side)=>({
    id:String(t.id),homeAway:side,winner:done?Boolean(t.winner):false,
    ...(done&&row.goals?.[side]!=null?{score:{value:Number(row.goals[side]),displayValue:String(row.goals[side])}}:{}),
    team:{id:String(t.id),displayName:t.name,name:t.name,logo:t.logo||null}
  });
  return{
    id:String(fid.id),uid:"s:600~l:"+id+"~e:"+fid.id,date:fid.date,
    name:teams.home.name+" vs "+teams.away.name,
    season:{year:Number(league.season)||null,slug:league.round||""},
    league:{name:label},footyedgeLeague:leagueCode,
    status:{type:{completed:done,name:done?"STATUS_FINAL":state==="PST"?"STATUS_POSTPONED":"STATUS_SCHEDULED",state:done?"post":"pre",detail:fid.status?.long||state}},
    competitions:[{id:String(fid.id),competitors:[compTeam(teams.home,"home"),compTeam(teams.away,"away")],odds:[]}]
  };
}
async function savedFixtureFallback(day){
  // Raw, date-stamped GitHub snapshot is source-visible and strictly fallback.
  const url="https://raw.githubusercontent.com/psyche-s/footyedge-board/main/data/"+day+"/fixtures.json";
  const response=await fetch(url,{headers:{accept:"application/json","user-agent":"FootyEdge/1.0"}});
  if(!response.ok)throw new Error("Saved snapshot unavailable");
  const saved=await response.json();
  if(!Array.isArray(saved?.response))throw new Error("Saved snapshot invalid");
  const events=saved.response.map(cachedEvent).filter(Boolean);
  if(!events.length)throw new Error("No reliably identified men's league matches in snapshot");
  return {events,footyedgeSources:{scoreboard:{
    live:false,kind:"saved-espn-fixture-snapshot",date:day,
    note:"Live ESPN scoreboard unavailable. Matches from dated saved fixture snapshot; do not present odds or results as live."
  }}};
}

export default async function handler(req,res){
  try{
    const dates=String(req.query.dates||"");
    const limit=String(req.query.limit||"1000");
    if(!/^\d{8}$/.test(dates))return res.status(400).json({error:"Invalid date"});
    const day=dates.slice(0,4)+"-"+dates.slice(4,6)+"-"+dates.slice(6,8);
    const url="https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard?dates="+encodeURIComponent(dates)+"&limit="+encodeURIComponent(limit);
    // ESPN's all-league scoreboard omits the men's Czech top flight.
    // Supplement using a published public-domain fixture/results feed.
    // If that source fails, preserve all ESPN matches and report a partial source.
    // Keep ESM Czech data out of the CommonJS serverless entry bundle.
    // A Czech module failure must not take the ESPN scoreboard offline.
    const czechTask=import("../assets/czech-first-league.mjs").then(async mod=>({
      data:await mod.loadCzechSeason(day),eventsForCzechDate:mod.eventsForCzechDate
    }));
    const faCupUrl = "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.fa/scoreboard?dates=" + dates + "&limit=250";
    const [espn,czech,faCup]=await Promise.allSettled([
      fetch(url,{headers:{"accept":"application/json","user-agent":"FootyEdge/1.0"}}),
      czechTask,
      fetch(faCupUrl, {headers:{accept:"application/json"},signal:AbortSignal.timeout(3500)}).then(response=>response.ok?response.json():null),
    ]);
    let payload=null;
    if(espn.status==="fulfilled"&&espn.value.ok){
      try{const data=await espn.value.json();if(Array.isArray(data.events))payload=data}catch{}
    }
    if(!payload){
      try{payload=await savedFixtureFallback(day)}
      catch{ return res.status(502).json({error:"Live scoreboard and dated saved fixtures unavailable"}); }
    }
    // The aggregate scoreboard does not reliably include early men's FA Cup rounds.
    if (faCup.status === "fulfilled" && Array.isArray(faCup.value?.events)) {
      const eventsById = new Map(payload.events.map(event => [String(event.id), event]));
      for (const event of faCup.value.events) {
        if (!event.id || !event.date || !event.competitions?.[0]?.competitors?.length) continue;
        eventsById.set(String(event.id), { ...event, footyedgeLeague: "eng.fa_cup" });
      }
      payload.events = [...eventsById.values()];
    }
    // ESPN's aggregate scoreboard can omit J1; append only individually
    // identifiable, date-matched fixtures in the repository's source snapshot.
    // Those rows are dated fixtures, NOT live scores or confirmed team news.
    let j1SnapshotCount=0;
    try{
      const archivedUrl="https://raw.githubusercontent.com/psyche-s/footyedge-board/main/data/"+day+"/fixtures.json";
      const sr=await fetch(archivedUrl,{headers:{accept:"application/json","user-agent":"FootyEdge/1.0"},signal:AbortSignal.timeout(6000)});
      if(sr.ok){
        const saved=await sr.json(),existing=new Set(payload.events.map(e=>String(e.id)));
        for(const row of saved.response||[]){
          if(Number(row?.league?.id)!==750||!/^(jpn\.1|J1 League|Japanese J1 League)$/i.test(String(row?.league?.name||"")))continue;
          const event=cachedEvent(row);
          if(!event||event.date.slice(0,10)!==day||existing.has(String(event.id)))continue;
          // Source snapshot has no live-result provenance. Suppress any misleading status.
          event.status={type:{completed:false,name:"STATUS_SCHEDULED",state:"pre",detail:"Dated fixture snapshot"}};
          for(const team of event.competitions[0].competitors)delete team.score;
          payload.events.push(event);existing.add(String(event.id));j1SnapshotCount++;
        }
      }
    }catch(e){console.warn("No supplemental dated J1 fixture snapshot",String(e).slice(0,90))}
    let supplemented=0;
    if(czech.status==="fulfilled"){
      const known=new Set(payload.events.map(e=>String(e.id)));
      for(const e of czech.value.eventsForCzechDate(czech.value.data.matches,day)){
        if(known.has(String(e.id)))continue;
        payload.events.push(e);known.add(String(e.id));supplemented++;
      }
    }
    payload.footyedgeSources={
      ...payload.footyedgeSources,j1League:{source:"dated ESPN-derived fixture snapshot",addedFixtures:j1SnapshotCount,liveScoresFromSnapshot:false},czechFirstLeague:{
        available:czech.status==="fulfilled",
        addedFixtures:supplemented,
        source:czech.status==="fulfilled"?czech.value.data.url:null,
        note:"Delayed public-domain schedule/results, not a live Czech scoreboard",
      }
    };
    // Vercel compiles this entry point as CommonJS. Keep the ESM helper behind
    // a native dynamic import so requiring the serverless function can boot.
    const {applyVerifiedFixtureStatuses}=await import('../assets/verified-fixture-status.mjs');
    applyVerifiedFixtureStatuses(payload,day);
    res.setHeader("Content-Type","application/json; charset=utf-8");
    res.setHeader("Cache-Control","public, s-maxage=60, stale-while-revalidate=120");
    return res.status(200).json(payload);
  }catch(error){return res.status(502).json({error:"Match schedule unavailable"});}
}
