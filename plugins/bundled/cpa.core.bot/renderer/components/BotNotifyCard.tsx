import {
    ReactMarkdown,
    cn,
    remarkGfm,
    type Components,
} from '@cpa/plugin-ui'

export interface BotNotifyCardProps {
    part?: {
        type?: string
        name?: string
        args?: Record<string, unknown>
        details?: Record<string, unknown>
        result?: string
    }
    value?: {
        type?: string
        name?: string
        args?: Record<string, unknown>
        details?: Record<string, unknown>
        result?: string
    }
}

const botNotifyMarkdownComponents: Components = {
    p: ({ children }) => (
        <p className="mb-3 last:mb-0 leading-relaxed text-[var(--text-primary)]">
            {children}
        </p>
    ),
    h1: ({ children }) => (
        <h1 className="mb-3 text-xl font-semibold tracking-tight text-[var(--text-primary)]">
            {children}
        </h1>
    ),
    h2: ({ children }) => (
        <h2 className="mb-2.5 text-lg font-semibold tracking-tight text-[var(--text-primary)]">
            {children}
        </h2>
    ),
    h3: ({ children }) => (
        <h3 className="mb-2 text-base font-semibold text-[var(--text-primary)]">
            {children}
        </h3>
    ),
    ul: ({ children }) => (
        <ul className="mb-3 list-disc space-y-1 pl-5 last:mb-0 text-[var(--text-primary)]">
            {children}
        </ul>
    ),
    ol: ({ children }) => (
        <ol className="mb-3 list-decimal space-y-1 pl-5 last:mb-0 text-[var(--text-primary)]">
            {children}
        </ol>
    ),
    li: ({ children }) => <li className="leading-relaxed">{children}</li>,
    a: ({ href, children }) => (
        <a
            href={href}
            target="_blank"
            rel="noreferrer"
            className="text-[var(--accent-blue)] underline-offset-2 hover:underline"
        >
            {children}
        </a>
    ),
    blockquote: ({ children }) => (
        <blockquote className="mb-3 border-l-2 border-[var(--border-subtle)] pl-3 text-[var(--text-secondary)] last:mb-0">
            {children}
        </blockquote>
    ),
    table: ({ children }) => (
        <div className="mb-3 overflow-x-auto last:mb-0">
            <table className="w-full border-collapse text-left text-[13px]">
                {children}
            </table>
        </div>
    ),
    th: ({ children }) => (
        <th className="border border-[var(--border-subtle)] bg-[var(--bg-sidebar-hover)] px-2 py-1.5 font-medium">
            {children}
        </th>
    ),
    td: ({ children }) => (
        <td className="border border-[var(--border-subtle)] px-2 py-1.5 align-top">
            {children}
        </td>
    ),
    pre: ({ children }) => (
        <pre
            className="my-3 overflow-x-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3 leading-relaxed text-[var(--text-primary)] last:mb-0"
            style={{ fontSize: 'var(--code-font-size, 12px)' }}
        >
            {children}
        </pre>
    ),
    code: ({ className, children }) => {
        const isBlock = Boolean(className)
        if (isBlock) {
            return (
                <code
                    className={cn('font-mono', className)}
                    style={{ fontSize: 'var(--code-font-size, 12px)' }}
                >
                    {children}
                </code>
            )
        }
        return (
            <code className="rounded bg-[var(--bg-sidebar-hover)] px-1 py-0.5 font-mono text-[0.9em] text-[var(--text-primary)]">
                {children}
            </code>
        )
    },
    hr: () => <hr className="my-4 border-[var(--border-subtle)]" />,
}

export function BotNotifyCard(props: BotNotifyCardProps) {
    const part = props.value ?? props.part
    const detailsMessage =
        typeof part?.details?.message === 'string' ? part.details.message.trim() : ''
    const argMessage =
        typeof part?.args?.message === 'string' ? part.args.message.trim() : ''
    const message = detailsMessage || argMessage || ''

    if (!message) {
        return null
    }

    return (
        <div
            data-testid="bot-notify-card"
            data-message-text
            className="min-w-0 not-first:mt-2.5 text-[14px] leading-[22px] text-[var(--text-primary)] font-[inherit] [overflow-wrap:anywhere]"
        >
            <div className="markdown-body prose prose-invert max-w-none min-w-0 [overflow-wrap:anywhere]">
                <ReactMarkdown
                    remarkPlugins={[remarkGfm]}
                    components={botNotifyMarkdownComponents}
                >
                    {message}
                </ReactMarkdown>
            </div>
        </div>
    )
}
