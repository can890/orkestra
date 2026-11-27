import { Fragment, useMemo, useState } from 'react';
import { parseMarkdown, type InlineToken, type MarkdownBlock } from '@/core/markdown';
import { CheckIcon, CopyIcon } from './icons';

function InlineNodes(props: { tokens: InlineToken[] }) {
  return (
    <>
      {props.tokens.map((token, index) => {
        switch (token.kind) {
          case 'text':
            return <Fragment key={index}>{token.text}</Fragment>;
          case 'code':
            return (
              <code key={index} className="cv-md-code">
                {token.code}
              </code>
            );
          case 'bold':
            return (
              <strong key={index}>
                <InlineNodes tokens={token.children} />
              </strong>
            );
          case 'italic':
            return (
              <em key={index}>
                <InlineNodes tokens={token.children} />
              </em>
            );
          case 'strike':
            return (
              <del key={index}>
                <InlineNodes tokens={token.children} />
              </del>
            );
          case 'link':
            return (
              <a
                key={index}
                href={token.href}
                target="_blank"
                rel="noopener noreferrer"
                className="cv-md-link"
              >
                {token.label}
              </a>
            );
        }
      })}
    </>
  );
}

function CodeBlock(props: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(props.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Kopyalama izin verilmediyse sessizce geç.
    }
  }

  return (
    <div className="cv-md-block">
      <div className="cv-md-block-head">
        <span className="cv-md-lang">{props.language || 'kod'}</span>
        <button
          type="button"
          className={`cv-md-copy${copied ? ' is-copied' : ''}`}
          onClick={() => void handleCopy()}
          aria-label={copied ? 'Kopyalandı' : 'Kodu kopyala'}
        >
          {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
          <span>{copied ? 'Kopyalandı' : 'Kopyala'}</span>
        </button>
      </div>
      <pre className="cv-md-pre">
        <code>{props.code}</code>
      </pre>
    </div>
  );
}

function BlockNode(props: { block: MarkdownBlock }) {
  const { block } = props;
  switch (block.kind) {
    case 'heading': {
      const Tag = `h${block.level}` as const;
      return (
        <Tag className={`cv-md-h is-h${block.level}`}>
          <InlineNodes tokens={block.tokens} />
        </Tag>
      );
    }
    case 'paragraph':
      return (
        <p className="cv-md-p">
          <InlineNodes tokens={block.tokens} />
        </p>
      );
    case 'code':
      return <CodeBlock language={block.language} code={block.code} />;
    case 'list': {
      const items = block.items.map((item, idx) => (
        <li key={idx} className={item.checked === undefined ? undefined : 'cv-md-task'}>
          {item.checked !== undefined && (
            <span className="cv-md-taskbox" aria-hidden="true">
              {item.checked ? '☑' : '☐'}
            </span>
          )}
          <InlineNodes tokens={item.tokens} />
          {item.children.map((child, childIdx) => (
            <BlockNode key={childIdx} block={child} />
          ))}
        </li>
      ));
      return block.ordered ? (
        <ol className="cv-md-list is-ordered" start={block.start}>
          {items}
        </ol>
      ) : (
        <ul className="cv-md-list">{items}</ul>
      );
    }
    case 'blockquote':
      return (
        <blockquote className="cv-md-quote">
          {block.lines.map((line, idx) => (
            <p key={idx}>
              <InlineNodes tokens={line} />
            </p>
          ))}
        </blockquote>
      );
    case 'table':
      return (
        <div className="cv-md-table-wrap">
          <table className="cv-md-table">
            <thead>
              <tr>
                {block.headers.map((cell, idx) => (
                  <th key={idx}>
                    <InlineNodes tokens={cell} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIdx) => (
                <tr key={rowIdx}>
                  {row.map((cell, cellIdx) => (
                    <td key={cellIdx}>
                      <InlineNodes tokens={cell} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'hr':
      return <hr className="cv-md-hr" />;
  }
}

export function MarkdownView(props: { text: string }) {
  const blocks = useMemo(() => parseMarkdown(props.text), [props.text]);
  return (
    <div className="cv-md">
      {blocks.map((block, index) => (
        <BlockNode key={index} block={block} />
      ))}
    </div>
  );
}
