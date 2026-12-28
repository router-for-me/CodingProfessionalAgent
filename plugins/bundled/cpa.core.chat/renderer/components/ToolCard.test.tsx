import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { ToolCard, type ToolCardPart } from './ToolCard.js'

function part(overrides: Partial<ToolCardPart> = {}): ToolCardPart {
  return {
    type: 'tool_call',
    id: 'tool-1',
    name: 'bash',
    args: { command: 'echo hi' },
    status: 'running',
    ...overrides,
  }
}

describe('ToolCard', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
  })

  const statuses = [
    'queued',
    'running',
    'awaiting_approval',
    'done',
    'error',
    'rejected',
    'aborted',
  ] as const

  it.each(statuses)('renders %s status badge', (status) => {
    render(
      <ToolCard
        part={part({ status })}
        onApprove={() => undefined}
        onReject={() => undefined}
      />,
    )
    expect(screen.getByTestId('tool-status')).toHaveAttribute(
      'data-tool-status',
      status,
    )
  })

  it('allows statusOverride for live Task18 status not stored in projection', () => {
    render(
      <ToolCard
        part={part({ status: 'done' })}
        statusOverride="queued"
        onApprove={() => undefined}
        onReject={() => undefined}
      />,
    )
    expect(screen.getByTestId('tool-status')).toHaveAttribute(
      'data-tool-status',
      'queued',
    )
  })

  it('shares the alias index across cards and uses the first matching composite ID', () => {
    const ownKeys = vi.fn(Reflect.ownKeys)
    const overlays = new Proxy({
      old: { toolCallId: 'task|old', status: 'error' },
      newer: { toolCallId: 'task|newer', status: 'done' },
    }, { ownKeys })
    const { rerender } = render(<ToolCard part={part({ id: 'unknown' })} toolOverlays={overlays} />)
    expect(screen.getByTestId('tool-status')).toHaveAttribute('data-tool-status', 'running')
    rerender(<ToolCard part={part({ id: 'task|new' })} toolOverlays={overlays} />)
    expect(screen.getByTestId('tool-status')).toHaveAttribute('data-tool-status', 'error')
    expect(ownKeys).toHaveBeenCalledTimes(1)
  })

  it('shows bash partial tail as preformatted output', () => {
    render(
      <ToolCard
        part={part({ name: 'bash', status: 'running' })}
        partialOutput={'line1\nline2\nline3'}
        onApprove={() => undefined}
        onReject={() => undefined}
      />,
    )
    const pre = screen.getByTestId('tool-partial-output')
    expect(pre.tagName).toBe('PRE')
    expect(pre).toHaveTextContent('line3')
  })

  it('shows edit details diff or patch content', () => {
    render(
      <ToolCard
        part={part({
          name: 'edit',
          args: { path: 'a.ts' },
          status: 'done',
        })}
        details={{ diff: '@@ -1 +1 @@\n-old\n+new' }}
        onApprove={() => undefined}
        onReject={() => undefined}
      />,
    )
    expect(screen.getByTestId('tool-diff')).toHaveTextContent('+new')
  })

  it('renders read image results as clickable data-url previews that open an enlarged overlay', () => {
    render(
      <ToolCard
        part={part({ name: 'read', args: { path: '/repo/photo.bmp' }, status: 'done' })}
        resultImages={[
          {
            mimeType: 'image/png',
            data: 'iVBORw0KGgo=',
            alt: 'diagram.png',
          },
          {
            mimeType: 'image/bmp',
            data: 'Qk0=',
          },
          {
            mimeType: 'image/png',
            data: 'data:text/html;base64,PHNjcmlwdD4=',
          },
        ]}
        onApprove={() => undefined}
        onReject={() => undefined}
      />,
    )
    const triggers = screen.getAllByTestId('tool-result-image')
    expect(triggers).toHaveLength(2)
    const image = screen.getByRole('img', { name: 'diagram.png' })
    expect(image).toHaveAttribute('src', 'data:image/png;base64,iVBORw0KGgo=')

    fireEvent.click(triggers[0]!)
    const preview = screen.getByTestId('tool-image-preview')
    expect(preview.parentElement).toBe(document.body)
    expect(preview.querySelector('img')).toHaveAttribute('src', 'data:image/png;base64,iVBORw0KGgo=')
    expect(screen.getByTestId('image-preview-counter')).toHaveTextContent('1 / 2')

    fireEvent.click(screen.getByTestId('image-preview-next'))
    expect(preview.querySelector('img')).toHaveAttribute('src', 'data:image/bmp;base64,Qk0=')
    expect(screen.getByTestId('image-preview-counter')).toHaveTextContent('2 / 2')

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByTestId('tool-image-preview')).not.toBeInTheDocument()
  })

  it('surfaces clickable read images from nested code-mode tool details', () => {
    render(
      <ToolCard
        part={part({ name: 'exec', args: { source: 'await tools.read({ path: "shot.png" })' }, status: 'done' })}
        details={{
          nestedTools: [
            {
              id: 'nested-1',
              name: 'read',
              args: { path: '/workspace/shot.png' },
              resultImages: [{ mimeType: 'image/png', data: 'c2hvdA==' }],
            },
          ],
        } as any}
        onApprove={() => undefined}
        onReject={() => undefined}
      />,
    )

    const trigger = screen.getByTestId('tool-result-image')
    expect(screen.getByRole('img', { name: 'shot.png' })).toHaveAttribute('src', 'data:image/png;base64,c2hvdA==')
    fireEvent.click(trigger)
    expect(screen.getByTestId('tool-image-preview')).toBeInTheDocument()
  })

  it('clears preview selection when images shrink and does not reopen when images return', () => {
    const { rerender } = render(
      <ToolCard
        part={part({ name: 'read', status: 'done' })}
        resultImages={[{ mimeType: 'image/png', data: 'aW1nMQ==', alt: 'first.png' }]}
        onApprove={() => undefined}
        onReject={() => undefined}
      />,
    )

    fireEvent.click(screen.getByTestId('tool-result-image'))
    expect(screen.getByTestId('tool-image-preview')).toBeInTheDocument()

    rerender(
      <ToolCard
        part={part({ name: 'read', status: 'done' })}
        resultImages={[]}
        onApprove={() => undefined}
        onReject={() => undefined}
      />,
    )
    expect(screen.queryByTestId('tool-image-preview')).not.toBeInTheDocument()

    rerender(
      <ToolCard
        part={part({ name: 'read', status: 'done' })}
        resultImages={[{ mimeType: 'image/png', data: 'aW1nMg==', alt: 'second.png' }]}
        onApprove={() => undefined}
        onReject={() => undefined}
      />,
    )
    expect(screen.queryByTestId('tool-image-preview')).not.toBeInTheDocument()
  })

  it('shows text tool results and approval actions', () => {
    const onApprove = vi.fn()
    const onReject = vi.fn()
    render(
      <ToolCard
        part={part({
          status: 'awaiting_approval',
          result: 'ok output',
        })}
        onApprove={onApprove}
        onReject={onReject}
      />,
    )
    expect(screen.getByText('ok output')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Approve/i }))
    fireEvent.click(screen.getByRole('button', { name: /Reject/i }))
    expect(onApprove).toHaveBeenCalledWith('tool-1')
    expect(onReject).toHaveBeenCalledWith('tool-1')
  })

  it('expands long args/results and stringifies cycles and BigInt safely', () => {
    const cyclic: Record<string, unknown> = { n: 1n }
    cyclic.self = cyclic

    render(
      <ToolCard
        part={part({
          args: cyclic,
          result: 'x'.repeat(500),
          status: 'done',
        })}
        onApprove={() => undefined}
        onReject={() => undefined}
      />,
    )

    expect(screen.getByTestId('tool-args')).toBeInTheDocument()
    expect(screen.getByTestId('tool-args').textContent).toMatch(/Circular|1/)

    const expand = screen.getByRole('button', { name: /Expand/i })
    fireEvent.click(expand)
    expect(screen.getByTestId('tool-result')).toHaveTextContent('x'.repeat(40))
  })

  it('shows localized built-in tool names instead of function names', async () => {
    const first = render(
      <ToolCard
        part={part({ name: 'memories_search', args: { queries: ['preference'] }, status: 'done' })}
        onApprove={() => undefined}
        onReject={() => undefined}
      />,
    )
    expect(screen.getByText('Memory search')).toBeInTheDocument()
    expect(screen.queryByText('memories_search')).not.toBeInTheDocument()
    first.unmount()

    await i18n.changeLanguage('zh-CN')
    render(
      <ToolCard
        part={part({ name: 'web_search', args: { query: 'latest release' }, status: 'running' })}
        onApprove={() => undefined}
        onReject={() => undefined}
      />,
    )
    expect(screen.getByText('在线搜索')).toBeInTheDocument()
    expect(screen.queryByText('web_search')).not.toBeInTheDocument()
  })

  it('never uses dangerouslySetInnerHTML for tool payloads', () => {
    const { container } = render(
      <ToolCard
        part={part({
          args: { html: '<img src=x onerror=alert(1)>' },
          result: '<script>alert(1)</script>',
          status: 'done',
        })}
        onApprove={() => undefined}
        onReject={() => undefined}
      />,
    )
    expect(container.querySelector('[dangerouslysetinnerhtml]')).toBeNull()
    expect(container.querySelectorAll('img, script')).toHaveLength(0)
    expect(screen.getByTestId('tool-result').textContent).toContain('<script>')
  })

  it('tracks active gallery image after navigation when trailing images are removed and distinguishes duplicate srcs', () => {
    const imgA = { mimeType: 'image/png', data: 'aW1nQQ==', alt: 'first.png' }
    const imgB = { mimeType: 'image/png', data: 'aW1nQg==', alt: 'second.png' }
    const { rerender } = render(
      <ToolCard
        part={part({ name: 'read', status: 'done' })}
        resultImages={[imgA, imgB]}
        onApprove={() => undefined}
        onReject={() => undefined}
      />,
    )

    // Open on the last image, navigate back to the first image, then remove the last image.
    const thumbs = screen.getAllByTestId('tool-result-image')
    fireEvent.click(thumbs[1]!)
    expect(screen.getByTestId('image-preview-counter')).toHaveTextContent('2 / 2')

    fireEvent.click(screen.getByTestId('image-preview-prev'))
    expect(screen.getByTestId('image-preview-counter')).toHaveTextContent('1 / 2')

    rerender(
      <ToolCard
        part={part({ name: 'read', status: 'done' })}
        resultImages={[imgA]}
        onApprove={() => undefined}
        onReject={() => undefined}
      />,
    )
    expect(screen.getByTestId('tool-image-preview')).toBeInTheDocument()
    expect(screen.getByTestId('tool-image-preview').querySelector('img')).toHaveAttribute('alt', 'first.png')

    // Duplicate direct images with identical bytes but different labels must both remain clickable.
    fireEvent.keyDown(window, { key: 'Escape' })
    rerender(
      <ToolCard
        part={part({ name: 'read', status: 'done' })}
        resultImages={[
          { mimeType: 'image/png', data: 'aW1nQQ==', alt: 'copy-1.png' },
          { mimeType: 'image/png', data: 'aW1nQQ==', alt: 'copy-2.png' },
        ]}
        onApprove={() => undefined}
        onReject={() => undefined}
      />,
    )
    const dupThumbs = screen.getAllByTestId('tool-result-image')
    expect(dupThumbs).toHaveLength(2)
    fireEvent.click(dupThumbs[1]!)
    expect(screen.getByTestId('image-preview-counter')).toHaveTextContent('2 / 2')
    expect(screen.getByTestId('tool-image-preview').querySelector('img')).toHaveAttribute('alt', 'copy-2.png')

    // Removing copy-1.png while viewing copy-2.png must keep copy-2.png open,
    // and nested data-URL copy of the same direct base64 image must be deduplicated.
    rerender(
      <ToolCard
        part={part({ name: 'read', status: 'done' })}
        resultImages={[{ mimeType: 'image/png', data: 'aW1nQQ==', alt: 'copy-2.png' }]}
        details={{
          nestedTools: [
            {
              id: 'nested-1',
              name: 'read',
              resultImages: [{ mimeType: 'image/png', data: 'data:image/png;base64,aW1nQQ==', alt: 'copy-2.png' }],
            },
          ],
        }}
        onApprove={() => undefined}
        onReject={() => undefined}
      />,
    )
    expect(screen.getAllByTestId('tool-result-image')).toHaveLength(1)
    expect(screen.getByTestId('tool-image-preview')).toBeInTheDocument()
    expect(screen.getByTestId('tool-image-preview').querySelector('img')).toHaveAttribute('alt', 'copy-2.png')
  })
})
