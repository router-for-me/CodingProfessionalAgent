import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { PluginCapabilityClient } from '@cpa/plugin-api'
import { useHostServices, useTranslation, useWorkspaceVisible } from '@cpa/plugin-ui'
import { useBotStore } from '../stores/botStore.js'

export interface BotDeleteConfirmModalProps {
    capabilityClient?: PluginCapabilityClient
}

export function BotDeleteConfirmModal({ capabilityClient }: BotDeleteConfirmModalProps) {
    const { t } = useTranslation()
    const workspaceVisible = useWorkspaceVisible()
    const titleId = useId()
    const descriptionId = useId()
    const cancelRef = useRef<HTMLButtonElement>(null)
    const confirmRef = useRef<HTMLButtonElement>(null)
    const services = useHostServices()
    const deletingBot = useBotStore((s) => s.deletingBot)
    const closeDeleteModal = useBotStore((s) => s.closeDeleteModal)
    const removeBot = useBotStore((s) => s.removeBot)
    const [deleting, setDeleting] = useState(false)

    useEffect(() => {
        if (deletingBot && workspaceVisible) {
            cancelRef.current?.focus()
        }
    }, [deletingBot, workspaceVisible])

    useEffect(() => {
        if (!deletingBot || !workspaceVisible) return
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !deleting) {
                event.preventDefault()
                closeDeleteModal()
            }
        }
        document.addEventListener('keydown', onKeyDown)
        return () => document.removeEventListener('keydown', onKeyDown)
    }, [deletingBot, workspaceVisible, deleting, closeDeleteModal])

    if (!deletingBot || typeof document === 'undefined') {
        return null
    }

    const handleConfirm = async () => {
        if (!capabilityClient || deleting) return
        setDeleting(true)
        try {
            const targetSessionId = deletingBot.sessionId
            const targetBotId = deletingBot.id
            await capabilityClient.invoke('bot:delete', [targetBotId])
            removeBot(targetBotId)
            closeDeleteModal()
            if (services?.sessions?.getCurrentSessionId?.() === targetSessionId) {
                void services?.navigation?.navigate?.('/')
            }
        } catch (err) {
            services?.ui?.pushToast?.(
                err instanceof Error ? err.message : String(err),
                'error',
            )
        } finally {
            setDeleting(false)
        }
    }

    return createPortal(
        <div
            className="fixed inset-0 z-[80] flex items-center justify-center bg-black/55 p-5 font-[inherit]"
            style={workspaceVisible ? undefined : { display: 'none' }}
            inert={!workspaceVisible}
            aria-hidden={!workspaceVisible}
            role="presentation"
            onMouseDown={(event) => {
                if (event.target === event.currentTarget && !deleting) {
                    closeDeleteModal()
                }
            }}
        >
            <div
                role="alertdialog"
                aria-modal="true"
                aria-labelledby={titleId}
                aria-describedby={descriptionId}
                className="w-full max-w-[420px] rounded-[18px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-5 text-[var(--text-primary)] shadow-2xl"
                onKeyDown={(event) => {
                    if (event.key !== 'Tab') return
                    if (event.shiftKey && document.activeElement === cancelRef.current) {
                        event.preventDefault()
                        confirmRef.current?.focus()
                    } else if (!event.shiftKey && document.activeElement === confirmRef.current) {
                        event.preventDefault()
                        cancelRef.current?.focus()
                    }
                }}
            >
                <h2 id={titleId} className="text-[18px] font-semibold">
                    {t('bot.delete.title', { defaultValue: 'Delete Bot' })}
                </h2>
                <p id={descriptionId} className="mt-3 text-[13px] text-[var(--text-secondary)]">
                    {t('bot.delete.description', {
                        name: deletingBot.name,
                        defaultValue: `Delete Bot "${deletingBot.name}" and its conversation history and subagents? This action cannot be undone.`,
                    })}
                </p>
                <div className="mt-6 flex justify-end gap-2">
                    <button
                        ref={cancelRef}
                        type="button"
                        onClick={closeDeleteModal}
                        disabled={deleting}
                        className="rounded-lg px-4 py-2 text-[13px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-sidebar-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                    >
                        {t('common.cancel', { defaultValue: 'Cancel' })}
                    </button>
                    <button
                        ref={confirmRef}
                        type="button"
                        data-testid="bot-delete-confirm"
                        onClick={() => void handleConfirm()}
                        disabled={deleting}
                        className="rounded-lg bg-red-500/15 px-4 py-2 text-[13px] font-medium text-red-400 transition-colors hover:bg-red-500/25 hover:text-red-300 disabled:opacity-40"
                    >
                        {t('bot.delete.confirm', { defaultValue: 'Delete' })}
                    </button>
                </div>
            </div>
        </div>,
        document.body,
    )
}
