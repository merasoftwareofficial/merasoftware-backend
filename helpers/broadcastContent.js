// One canonical document and one renderer for both preview and WhatsApp queue text.
const FIELDS = [{ key: 'name', label: 'Recipient name', sample: 'Sandeep Singh' }];
const fail = message => { throw Object.assign(new Error(message), { status: 400 }); };
function marksFor(value) {
  return (value.marks || []).map(mark => {
    if (!['bold', 'italic', 'link'].includes(mark.type)) fail('Unsupported message formatting.');
    if (mark.type === 'link') {
      const href = mark.attrs?.href;
      if (typeof href !== 'string' || !/^https?:\/\//i.test(href)) fail('Use an http or https link.');
      return { type: 'link', attrs: { href } };
    }
    return { type: mark.type };
  });
}
function content(input, { fields = FIELDS, allowEmpty = false } = {}) {
  let size = 0;
  const supportsNameField = fields.some(field => field.key === 'name');
  function expandNameTokens(child) {
    if (!supportsNameField || child.type !== 'text' || !/\{\{\s*name\s*\}\}/.test(child.text)) return [child];
    const parts = child.text.split(/(\{\{\s*name\s*\}\})/g).filter(Boolean);
    return parts.map(part => (/^\{\{\s*name\s*\}\}$/.test(part)
      ? { type: 'emailVariable', attrs: { key: 'name' }, ...(child.marks ? { marks: child.marks } : {}) }
      : { type: 'text', text: part, ...(child.marks ? { marks: child.marks } : {}) }));
  }
  const hasBold = item => Array.isArray(item?.marks) && item.marks.some(m => m.type === 'bold');
  function stripLegacyBoldStars(children) {
    const out = children.map(item => ({ ...item }));
    for (let i = 0; i < out.length; i++) {
      if (!hasBold(out[i])) continue;
      let j = i;
      while (j + 1 < out.length && hasBold(out[j + 1])) j++;
      const prev = i > 0 ? out[i - 1] : null;
      const next = j + 1 < out.length ? out[j + 1] : null;
      if (prev?.type === 'text' && !hasBold(prev) && prev.text.endsWith('*') &&
          next?.type === 'text' && !hasBold(next) && next.text.startsWith('*')) {
        prev.text = prev.text.slice(0, -1);
        next.text = next.text.slice(1);
      }
      i = j;
    }
    return out.filter(item => item.type !== 'text' || item.text.length > 0);
  }
  function node(value, depth = 0) {
    if (!value || depth > 12 || ++size > 4000) fail('Message is too large.');
    const { type } = value;
    if (type === 'text') {
      if (typeof value.text !== 'string' || value.text.length > 10000) fail('Invalid message text.');
      const marks = marksFor(value);
      return { type, text: value.text, ...(marks.length ? { marks } : {}) };
    }
    if (type === 'emailVariable') {
      if (!fields.some(field => field.key === value.attrs?.key)) fail('Unknown message detail.');
      const marks = marksFor(value);
      return { type, attrs: { key: value.attrs.key }, ...(marks.length ? { marks } : {}) };
    }
    if (type === 'hardBreak') return { type };
    const allowedChildren = { doc: ['paragraph', 'bulletList'], paragraph: ['text', 'emailVariable', 'hardBreak'], bulletList: ['listItem'], listItem: ['paragraph', 'bulletList'] };
    if (!allowedChildren[type] || !Array.isArray(value.content)) fail('Invalid message document.');
    const rawChildren = value.content.flatMap(child => {
      if (!allowedChildren[type].includes(child.type)) fail('Unsupported message structure.');
      const built = node(child, depth + 1);
      return type === 'paragraph' ? expandNameTokens(built) : [built];
    });
    const children = type === 'paragraph' ? stripLegacyBoldStars(rawChildren) : rawChildren;
    return { type, content: children };
  }
  if (input?.type !== 'doc') fail('Write a message first.');
  // Tiptap omits empty paragraph content.
  const expand = value => value && typeof value === 'object' ? { ...value, ...(['doc', 'paragraph', 'bulletList', 'listItem'].includes(value.type) ? { content: (value.content || []).map(expand) } : {}) } : value;
  const doc = node(expand(input));
  const plain = render(doc, { name: 'Recipient' });
  if (!plain.trim() && !allowEmpty) fail('Write a message first.');
  if (plain.length > 20000 || JSON.stringify(doc).length > 100000) fail('Message is too long.');
  return doc;
}
// In recipient values, break WhatsApp's formatting delimiters without interpreting values as tokens.
const literal = value => String(value || '').replace(/[\r\n]+/g, ' ').replace(/([*_~`])/g, '$1\u200b');
const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
function render(doc, values = {}, { html = false } = {}) {
  function visit(node) {
    if (node.type === 'hardBreak') return html ? '<br>' : '\n';
    if (node.type === 'text' || node.type === 'emailVariable') {
      const raw = node.type === 'emailVariable' ? values[node.attrs.key] || '' : node.text;
      let text = html ? escapeHtml(raw) : node.type === 'emailVariable' ? literal(raw) : raw;
      for (const mark of node.marks || []) {
        if (mark.type === 'link' && mark.attrs.href !== raw) text += ` (${html ? escapeHtml(mark.attrs.href) : mark.attrs.href})`;
        if (mark.type === 'bold' && text.trim()) text = html ? `<strong>${text}</strong>` : `*${text}*`;
        if (mark.type === 'italic' && text.trim()) text = html ? `<em>${text}</em>` : `_${text}_`;
      }
      return text;
    }
    const children = node.content || [];
    if (html) {
      const tags = { doc: 'div', paragraph: 'p', bulletList: 'ul', listItem: 'li' };
      const tag = tags[node.type];
      return `<${tag}>${children.map(visit).join('')}</${tag}>`;
    }
    if (node.type === 'bulletList') return children.map(child => `- ${visit(child)}`).join('\n');
    return children.map(visit).join(node.type === 'doc' ? '\n\n' : node.type === 'listItem' ? '\n' : '');
  }
  return visit(doc).trim();
}
const encode = (doc, options) => JSON.stringify(content(doc, options));
const decode = (message, options) => content(JSON.parse(message), options);
const title = doc => render(doc, { name: 'Recipient' }).split('\n')[0].replace(/[*_]/g, '').slice(0, 100) || 'Message';
/** Does this message greet the recipient by name? A lead with no name can't receive such a message. */
const usesName = node => node.type === 'emailVariable' ? node.attrs?.key === 'name' : (node.content || []).some(usesName);
/** Plain text as a message document: a blank line starts a paragraph, a line break stays inside it. */
const textToDoc = text => ({ type: 'doc', content: String(text).split(/\n{2,}/).map(paragraph => ({
  type: 'paragraph',
  content: paragraph.split('\n').flatMap((line, index) => [...(index ? [{ type: 'hardBreak' }] : []), { type: 'text', text: line }]),
})) });
// A versioned composition wraps the existing text codec; Auto Reply keeps its text-only contract.
function composition(input) {
  const empty = { type: 'doc', content: [{ type: 'paragraph', content: [] }] };
  const optional = doc => content(doc || empty, { allowEmpty: true });
  const doc = optional(input.doc), caption = optional(input.caption);
  const media = input.media ? require('./broadcastMedia').validateMedia(input.media) : null;
  const position = input.position || 'after';
  if (!['before', 'after'].includes(position)) fail('Choose text before or after media.');
  const subject = String(input.subject || '').trim();
  if (subject.length > 300 || /[\r\n]/.test(subject)) fail('Use an email subject on one line, up to 300 characters.');
  if (!media && render(caption, { name: 'Recipient' })) fail('A caption needs media.');
  if (!media && !render(doc, { name: 'Recipient' })) fail('Write a message or choose media.');
  if (render(caption, { name: 'Recipient' }).length > 1024) fail('Keep the caption within 1024 characters.');
  return { version: 2, doc, caption, media, position, subject };
}
function readComposition(message) {
  const value = JSON.parse(message);
  return value.version === 2 ? composition(value) : { version: 1, doc: content(value), caption: null, media: null, position: 'after', subject: '' };
}
function compositionParts(value, values) {
  const text = render(value.doc, values), caption = value.caption ? render(value.caption, values) : '';
  if (text.length > 60000) fail('Personalized text exceeds 60000 characters.');
  if (caption.length > 1024) fail('Personalized caption exceeds 1024 characters.');
  const parts = value.media ? [{ text: caption, media: value.media }] : [];
  if (text) value.position === 'before' ? parts.unshift({ text }) : parts.push({ text });
  return parts;
}
function compositionHtml(value, values) {
  return compositionParts(value, values).map(part => part.media
    ? `<div>${part.media.kind === 'video' ? `<a href="${escapeHtml(part.media.url)}"><img src="${escapeHtml(part.media.url.replace(/\.mp4(?:\?.*)?$/, '.jpg'))}" alt="Open video" style="max-width:100%">Open video</a>` : `<img src="${escapeHtml(part.media.url)}" alt="" style="max-width:100%">`}${part.text ? render(value.caption, values, { html: true }) : ''}</div>`
    : render(value.doc, values, { html: true })).join('');
}
const compositionUsesName = value => usesName(value.doc) || (value.caption && usesName(value.caption));
const requiresConfirmedName = broadcast => broadcast?.templatePurpose !== 'offer_campaign' && compositionUsesName(readComposition(broadcast.message));
const firstLine = text => String(text || '').split('\n').map(line => line.trim()).find(Boolean) || '';
const compositionTitle = (value, { preferBody = false } = {}) => {
  const bodyLine = firstLine(render(value.doc, { name: 'Recipient' }) || (value.caption && render(value.caption, { name: 'Recipient' }))).replace(/[*_]/g, '');
  const primary = preferBody ? (bodyLine || value.subject) : (value.subject || bodyLine);
  return (primary || 'Media message').slice(0, 100);
};
function resolveOfferPlaceholders(comp, offer) {
  const price = Number(offer?.offerPrice || 0);
  const tokens = {
    '{{offer_title}}': String(offer?.title || ''),
    '{{offer_price}}': `₹${price.toLocaleString('en-IN')}`,
    '{{offer_url}}': `https://merasoftware.com/offers/${String(offer?.slug || '')}`,
  };
  const replaceText = str => {
    let out = String(str || '');
    for (const [token, val] of Object.entries(tokens)) out = out.split(token).join(val);
    return out;
  };
  const walkDoc = node => {
    if (!node || typeof node !== 'object') return node;
    const next = { ...node };
    if (next.type === 'text' && typeof next.text === 'string') next.text = replaceText(next.text);
    if (Array.isArray(next.marks)) {
      next.marks = next.marks.map(m => (m?.type === 'link' && typeof m.attrs?.href === 'string'
        ? { ...m, attrs: { ...m.attrs, href: replaceText(m.attrs.href) } }
        : m));
    }
    if (Array.isArray(next.content)) next.content = next.content.map(walkDoc);
    return next;
  };
  return {
    ...comp,
    doc: walkDoc(comp.doc),
    caption: comp.caption ? walkDoc(comp.caption) : null,
    subject: replaceText(comp.subject || ''),
  };
}
function findOfferPreviewUrl(text, offerSlug) {
  const slug = String(offerSlug || '').trim().toLowerCase();
  if (!slug || !text || typeof text !== 'string') return '';
  const matches = text.match(/https?:\/\/[^\s<>"'`]+/gi) || [];
  for (const raw of matches) {
    const cleaned = raw.replace(/[).,;:!?\]}]+$/, '');
    try {
      const pathname = new URL(cleaned).pathname.replace(/\/+$/, '').toLowerCase();
      if (pathname === `/offers/${slug}` || pathname === `/offer/${slug}`) return cleaned;
    } catch {
      // Ignore malformed URL-like text.
    }
  }
  return '';
}
module.exports = { FIELDS, content, encode, decode, render, title, usesName, textToDoc, fail, composition, readComposition, compositionParts, compositionHtml, compositionUsesName, requiresConfirmedName, compositionTitle, resolveOfferPlaceholders, findOfferPreviewUrl };
