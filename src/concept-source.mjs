// Only use offsets from the original file. Serializing the preview would persist
// the viewer, rewritten URLs and transient state, and can remove lesson scripts.
import {parse} from 'parse5';
const eligible=/^(?:div|article|section|aside|p|h[1-6]|li|blockquote|td|th|dt|dd|figcaption|figure|main|header|footer|address|details)$/;
const htmlNS='http://www.w3.org/1999/xhtml';
const attr=(node,name)=>node.attrs?.find(a=>a.name===name)?.value ?? '';

const conflict=()=>{throw Error('Source and selection do not match')};
// Keep the viewer's UTF-16 offsets intact. Restore a separator between adjacent
// paragraphs in the API input without sending any surrounding text.
function content(node,layout) {
  if (node.nodeName==='#text') {
    if (layout.pos<=layout.from && layout.from<layout.pos+node.value.length)
      layout.first=node.parentNode;
    layout.pos+=node.value.length;
    return node.value;
  }
  if (['style','script','noscript','template','button','input','select','textarea','canvas','svg'].includes(node.tagName)) return '';
  const separate=eligible.test(node.tagName)||node.tagName==='br';
  if(separate) layout.breaks.add(layout.pos);
  const result=(node.childNodes??[]).map(n=>content(n,layout)).join('');
  if(separate) layout.breaks.add(layout.pos);
  return result;
}
export function locate(source, spec) {
  if (!spec || !Number.isInteger(spec.from) || spec.from<0 || !Array.isArray(spec.path) || !spec.path.length || spec.path.length>100 ||
    typeof spec.text!=='string' || (!spec.preview && !spec.text.trim()) || spec.text.length>16000 ||
    typeof spec.context!=='string' || spec.context.length>120000) conflict();
  const doc=parse(source,{sourceCodeLocationInfo:true});
  const html=doc.childNodes.find(n=>n.tagName==='html');
  let block=html?.childNodes.find(n=>n.tagName==='body');
  for (const step of spec.path) {
    if (!Array.isArray(step) || step.length!==4) conflict();
    const [tag,index,id,qap]=step;
    if (typeof tag!=='string'||!Number.isSafeInteger(index)||index<0) conflict();
    block=block?.childNodes.filter(n=>n.tagName===tag)[index];
    if (!block || block.namespaceURI!==htmlNS || attr(block,'id')!==id || attr(block,'data-qap')!==qap) conflict();
  }
  const layout={pos:0,breaks:new Set(),from:spec.from};
  if (!eligible.test(block.tagName) || !block.sourceCodeLocation?.startTag ||
      content(block,layout)!==spec.context || spec.context.slice(spec.from,spec.from+spec.text.length)!==spec.text) conflict();
  // The common ancestor describes the full quote. Insert at the first
  // selected paragraph, heading, table cell etc., even for a longer range.
  let anchor=layout.first || block;
  while (anchor!==block && !eligible.test(anchor.tagName)) anchor=anchor.parentNode;
  let up=0;
  for(let el=anchor;el!==block;el=el.parentNode) if(++up>100) conflict();
  if (!anchor.sourceCodeLocation?.startTag || anchor.namespaceURI!==htmlNS) conflict();
  const owned=el=>{
    const images=el.childNodes.filter(n=>n.tagName==='img' && attr(n,'data-vhb-concept')==='1');
    if (images.length>1) conflict();
    return images[0];
  };
  const current=owned(anchor);
  // 1.9.0 stored spanning images directly on the common ancestor.
  const legacy=anchor!==block && owned(block);
  const useLegacy=legacy && spec.image && attr(legacy,'data-vhb-key')===spec.image &&
    (spec.preview || (!current && attr(legacy,'data-vhb-from')===String(spec.from) &&
      attr(legacy,'data-vhb-to')===String(spec.from+spec.text.length)));
  const image=useLegacy?legacy:current;
  if (spec.preview && image && Number(attr(image,'data-vhb-up')||0)!==(useLegacy?0:up)) conflict();
  if (image && (!image.sourceCodeLocation?.startTag ||
      !/^data:image\/webp;base64,[A-Za-z0-9+/]+=*$/.test(attr(image,'src')))) conflict();
  if (spec.image !== (image ? attr(image,'data-vhb-key') : '')) conflict();
  if (image && (!/^[a-f0-9]{32}$/.test(spec.image) || (spec.preview && (
      attr(image,'data-vhb-from')!==String(spec.from) ||
      spec.text!==spec.context.slice(spec.from,Number(attr(image,'data-vhb-to'))))))) conflict();
  const start=anchor.sourceCodeLocation.startTag.endOffset;
  if (image && image.sourceCodeLocation.startOffset<block.sourceCodeLocation.startTag.endOffset) conflict();
  const lines=[];
  let pos=0;
  for (const offset of layout.breaks) {
    const i=offset-spec.from;
    if (i<=pos || i>=spec.text.length || /\s/.test(spec.text[i-1]+spec.text[i])) continue;
    lines.push(spec.text.slice(pos,i));
    pos=i;
  }
  lines.push(spec.text.slice(pos));
  const separated=lines.join('\n');
  return {start,up,occupied:!!(useLegacy && current),old:image && image.sourceCodeLocation.startTag,src:image && attr(image,'src'),
    quote:image && attr(image,'data-vhb-quote'),input:separated.length<=16000?separated:spec.text};
}
export function erase(source,spec,location) {
  const {old}=location;
  if (!old || !spec.preview) conflict();
  const result=source.slice(0,old.startOffset)+source.slice(old.endOffset);
  if (!location.occupied && locate(result,{...spec,image:''}).old) conflict();
  return result;
}
export function patch(source,spec,location,src,width,key,quote) {
  if (!/^[a-f0-9]{64}$/.test(quote)) conflict();
  if (!/^[a-f0-9]{32}$/.test(key)) conflict();
  if (!Number.isInteger(width)||width<16||width>1024 ||
      !/^data:image\/webp;base64,[A-Za-z0-9+/]+=*$/.test(src)) conflict();
  if (location.occupied) conflict();
  const {old,up}=location;
  const start=location.start-(old && old.endOffset<=location.start ? old.endOffset-old.startOffset : 0);
  const depth=up?' data-vhb-up="'+up+'"':'';
  const style='display:block;max-width:100%;height:auto;grid-column:1 / -1;margin:0 0 0.6em;cursor:zoom-in';
  const tag='<img data-vhb-concept="1" data-vhb-key="'+key+'" data-vhb-quote="'+quote+'" data-vhb-from="'+spec.from+'" data-vhb-to="'+(spec.from+spec.text.length)+'"'+depth+' alt="" width="'+width+'" height="'+width+'" style="'+style+'" src="'+src+'">';
  const rest=old ? source.slice(0,old.startOffset)+source.slice(old.endOffset) : source;
  const result=rest.slice(0,start)+tag+rest.slice(start);
  // Confirm the same element owns the generated tag after HTML error recovery.
  const check=locate(result,{...spec,image:key});
  if (check.old?.startOffset!==start || check.old?.endOffset!==start+tag.length) conflict();
  return {result,style,up};
}
