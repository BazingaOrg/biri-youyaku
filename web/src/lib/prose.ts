/** Shared editorial typography for ReactMarkdown outputs across notes and cards. */
export const PROSE = [
  'prose max-w-none break-words text-[15.5px] leading-[1.82] text-ink/95 dark:prose-invert',
  'prose-headings:font-serif prose-headings:font-semibold prose-headings:tracking-[0.005em] prose-headings:text-ink',
  'prose-h2:mt-9 prose-h2:mb-3.5 prose-h2:border-b prose-h2:border-line/70 prose-h2:pb-2 prose-h2:text-[1.28rem]',
  'prose-h3:mt-6 prose-h3:mb-2 prose-h3:text-[1.06rem]',
  'prose-p:my-3.5 prose-strong:font-semibold prose-strong:text-ink',
  'prose-a:font-medium prose-a:text-brand prose-a:underline prose-a:decoration-brand/35 prose-a:underline-offset-[3px] hover:prose-a:decoration-brand',
  'prose-blockquote:my-5 prose-blockquote:rounded-r-xl prose-blockquote:border-l-2 prose-blockquote:border-brand/55 prose-blockquote:bg-lift/65 prose-blockquote:py-2.5 prose-blockquote:px-4 prose-blockquote:not-italic prose-blockquote:text-ink/85',
  'prose-ul:my-3.5 prose-ol:my-3.5 prose-li:my-1.5 prose-li:marker:text-brand/55',
  'prose-hr:my-8 prose-hr:border-line/80',
  'prose-code:rounded-md prose-code:border prose-code:border-line/70 prose-code:bg-lift/80 prose-code:px-1.5 prose-code:py-0.5 prose-code:text-[0.86em] prose-code:font-normal prose-code:text-ink prose-code:before:content-none prose-code:after:content-none',
  '[&_pre]:overflow-x-auto [&_pre]:rounded-xl [&_pre]:border [&_pre]:border-line/70 [&_pre]:bg-lift/80 [&_pre]:text-ink [&_pre_code]:border-0 [&_pre_code]:bg-transparent [&_pre_code]:p-0',
  '[&_table]:block [&_table]:overflow-x-auto [&_code]:break-all',
].join(' ')
