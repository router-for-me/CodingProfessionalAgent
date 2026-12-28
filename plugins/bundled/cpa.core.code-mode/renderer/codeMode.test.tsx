import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { HostServicesProvider } from '@cpa/plugin-ui'
import { CodeModeSettings } from './settings'
import { ExecToolCard } from './ExecToolCard'

function services(mode = 'direct') {
    const snapshot = { toolMode: mode }
    return { settings: { getSnapshot: () => snapshot, get: async () => snapshot, update: vi.fn(async () => {}), subscribe: () => () => {} }, rendererContributions: { selectChatRenderer: vi.fn((value) => ({ id: 'ordinary-tool', pluginId: 'test-plugin', component: () => <span>{value.name} nested card</span> })) } } as any
}

describe('Code Mode settings and cards', () => {
    it.each(['direct', 'code', 'code-only'])('renders the %s mode with a custom combobox', async (mode) => {
        await i18n.changeLanguage('en')
        render(<HostServicesProvider services={services(mode)}><CodeModeSettings /></HostServicesProvider>)
        expect(screen.getByRole('combobox')).toBeInTheDocument()
        expect(document.querySelector('select')).toBeNull()
        const expected = { direct: 'Direct tools (default)', code: 'Tools and code', 'code-only': 'Code tools only' }[mode]
        expect(screen.getByRole('combobox')).toHaveTextContent(expected!)
        expect(screen.getByLabelText('Default exec yield')).toHaveValue(30000)
        expect(screen.getAllByText('ms').length).toBeGreaterThan(0)
    })
    it('persists tool lists on blur without swallowing separators', async () => {
        await i18n.changeLanguage('en')
        const host = services()
        render(<HostServicesProvider services={host}><CodeModeSettings /></HostServicesProvider>)
        await waitFor(() => expect(screen.getByRole('combobox')).toBeInTheDocument())
        const input = screen.getByLabelText('Excluded nested tool names (comma-separated)')
        fireEvent.change(input, { target: { value: 'read, bash' } })
        fireEvent.blur(input)
        expect(host.settings.update).toHaveBeenCalledWith({ excludedToolNames: ['read', 'bash'] })
    })
    it.each(['en', 'zh-CN'])('renders a yielded cell and folded reusable nested cards in %s', async (locale) => {
        await i18n.changeLanguage(locale)
        const host = services()
        render(<HostServicesProvider services={host}><ExecToolCard value={{ type: 'tool_call', id: 'parent', name: 'exec', args: { source: 'await tools.read({path:"a"})' }, result: 'Cell cell-1 yielded; use wait with cell_id to continue.' }} details={{ cellId: 'cell-1', status: 'yielded', nestedTools: [{ type: 'tool_call', id: 'nested', name: 'read', status: 'done', result: 'output' }] }} /></HostServicesProvider>)
        expect(screen.getByText(locale === 'en' ? 'Yielded' : '已让出')).toBeInTheDocument()
        expect(screen.getByText('await tools.read({path:"a"})')).toBeInTheDocument()
        expect(screen.getByText('read nested card')).toBeInTheDocument()
        expect(document.querySelector('details')).not.toHaveAttribute('open')
        expect(host.rendererContributions.selectChatRenderer).toHaveBeenCalled()
    })
    it('renders nested tools from the live overlay before exec finishes', async () => {
        await i18n.changeLanguage('en')
        const host = services()
        render(<HostServicesProvider services={host}><ExecToolCard value={{ type: 'tool_call', id: 'call_exec|fc', name: 'exec', args: { source: 'await tools.todo({})' }, status: 'running' }} toolOverlays={{ call_exec: { toolCallId: 'call_exec', details: { cellId: 'cell-1', status: 'running', nestedTools: [{ type: 'tool_call', id: 'nested', name: 'todo', status: 'done', result: 'updated' }] } } }} /></HostServicesProvider>)
        expect(screen.getByText('Running')).toBeInTheDocument()
        expect(screen.getByText('todo nested card')).toBeInTheDocument()
        expect(screen.getByText('cell_id: cell-1')).toBeInTheDocument()
    })
    it('shares the alias index between exec and wait without leaking the previous cell', () => {
        const ownKeys = vi.fn(Reflect.ownKeys)
        const overlays = new Proxy({
            first: { toolCallId: 'exec|old', details: { cellId: 'cell-a' } },
            second: { toolCallId: 'wait|old', details: { cellId: 'cell-b' } },
        }, { ownKeys })
        const { rerender } = render(<ExecToolCard part={{ id: 'exec|new', name: 'exec' }} toolOverlays={overlays} />)
        expect(screen.getByText('cell_id: cell-a')).toBeInTheDocument()
        rerender(<ExecToolCard part={{ id: 'wait|new', name: 'wait' }} toolOverlays={overlays} />)
        expect(screen.getByText('cell_id: cell-b')).toBeInTheDocument()
        expect(screen.queryByText('cell_id: cell-a')).not.toBeInTheDocument()
        expect(ownKeys).toHaveBeenCalledTimes(1)
    })
    it('shows wait identity and termination intent', async () => {
        await i18n.changeLanguage('en')
        render(<HostServicesProvider services={services()}><ExecToolCard value={{ id: 'wait', name: 'wait', args: { cell_id: 'cell-2', terminate: true }, status: 'done', result: 'Cell cell-2 terminated.' }} /></HostServicesProvider>)
        expect(screen.getByText('Terminated')).toBeInTheDocument()
        expect(screen.getByText(/cell-2 Terminate requested/)).toBeInTheDocument()
    })
    it('opens enlarged image preview overlay when clicking exec result images', async () => {
        await i18n.changeLanguage('en')
        render(
            <HostServicesProvider services={services()}>
                <ExecToolCard
                    value={{ type: 'tool_call', id: 'exec-img', name: 'exec', args: { source: 'image(img)' }, status: 'done' }}
                    resultImages={[{ mimeType: 'image/png', data: 'aW1nMQ==' }, { mimeType: 'image/bmp', data: 'Qk0=' }]}
                />
            </HostServicesProvider>,
        )
        const triggers = screen.getAllByTestId('exec-result-image')
        expect(triggers).toHaveLength(2)
        fireEvent.click(triggers[0]!)
        const preview = screen.getByTestId('tool-image-preview')
        expect(preview.parentElement).toBe(document.body)
        expect(preview.querySelector('img')).toHaveAttribute('src', 'data:image/png;base64,aW1nMQ==')
        fireEvent.keyDown(window, { key: 'Escape' })
        expect(screen.queryByTestId('tool-image-preview')).not.toBeInTheDocument()
    })
})
