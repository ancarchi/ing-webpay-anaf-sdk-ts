/** Calendar-based operational due-date calculation. The host supplies the applicable policy and holidays. */
export function calculateFiscalDueDate(input:{
  readonly issueDate:string;
  readonly days:number;
  readonly basis:"calendar"|"business";
  readonly holidays?:readonly string[];
}):string {
  const parse=(value:string)=>{
    if(typeof value!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(value))throw Error("Invalid fiscal calendar date");
    const date=new Date(value+"T00:00:00.000Z");
    if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==value||Number(value.slice(0,4))<2000)throw Error("Invalid fiscal calendar date");
    return date;
  };
  if(!Number.isSafeInteger(input.days)||input.days<1||input.days>366||(input.basis!=="calendar"&&input.basis!=="business"))throw Error("Invalid fiscal deadline policy");
  if(input.basis==="business"&&!Array.isArray(input.holidays))throw Error("Explicit holiday calendar required");
  const holidays=input.holidays??[];
  if(!Array.isArray(holidays)||holidays.length>3660)throw Error("Invalid holiday calendar");
  const excluded=new Set(holidays.map(value=>parse(value).toISOString().slice(0,10)));
  const date=parse(input.issueDate);
  let remaining=input.days;
  for(let elapsed=0;elapsed<5000&&remaining>0;elapsed++){
    date.setUTCDate(date.getUTCDate()+1);
    const key=date.toISOString().slice(0,10);
    if(input.basis==="calendar"||(![0,6].includes(date.getUTCDay())&&!excluded.has(key)))remaining--;
  }
  if(remaining!==0||date.getUTCFullYear()>9999)throw Error("Fiscal deadline outside supported range");
  return date.toISOString().slice(0,10);
}
