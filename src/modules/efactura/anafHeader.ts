/**
 * Restricted ANAF response grammar: one complete header element, with scalar
 * attributes and no child elements. This is deliberately not a generic XML parser.
 * Anything outside this narrow success envelope is unknown, never a receipt.
 */
export function parseAnafHeader(xml:unknown): Readonly<Record<string,string>> | null {
  if(typeof xml!=="string"||Buffer.byteLength(xml,"utf8")>64*1024||
     /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/.test(xml))return null;
  const text=xml.replace(/^\uFEFF/,"").replace(/^[ \t\r\n]+|[ \t\r\n]+$/g,"");
  const root=/^(?:<\?xml[ \t\r\n]+version=(?:"1\.0"|'1\.0')(?:[ \t\r\n]+encoding=(?:"UTF-8"|'UTF-8'))?(?:[ \t\r\n]+standalone=(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*\?>[ \t\r\n]*)?<((?:[A-Za-z_][\w.-]*:)?header)(?=[ \t\r\n/>])/.exec(text);
  if(!root)return null;
  let i=root[0].length;
  const attrs:Record<string,string>=Object.create(null);
  const attr=/[ \t\r\n]+([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)[ \t\r\n]*=[ \t\r\n]*(?:"([^"<&]*)"|'([^'<&]*)')/y;
  for(let count=0;count<=64;count++){
    const tail=text.slice(i);
    if(/^[ \t\r\n]*\/>$/.test(tail)||tail.trim()===("></"+root[1]+">")||
       (tail.startsWith(">")&&tail.slice(1).trim()===("</"+root[1]+">"))) {
      const prefix=root[1].includes(":")?root[1].split(":")[0]:null;
      if(prefix&&!attrs["xmlns:"+prefix])return null;
      for(const name of Object.keys(attrs)){
        if(name.includes(":")&&!name.startsWith("xmlns:"))return null;
      }
      return Object.freeze(attrs);
    }
    attr.lastIndex=i;
    const m=attr.exec(text);
    if(!m||count===64||Object.hasOwn(attrs,m[1]))return null;
    attrs[m[1]]=m[2]??m[3];
    i=attr.lastIndex;
  }
  return null;
}
