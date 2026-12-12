import { memo } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';

export default memo(function MinutesPreview({ content }: { content: string }) {
  const html = DOMPurify.sanitize(marked.parse(content, { async: false }));
  return <div className="markdown" dangerouslySetInnerHTML={{ __html: html }} />;
});
