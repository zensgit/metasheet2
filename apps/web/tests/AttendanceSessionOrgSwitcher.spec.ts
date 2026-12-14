import { createApp, h, nextTick, ref, type App as VueApp, type Component } from 'vue'
import { afterEach, describe, expect, it } from 'vitest'
import AttendanceSessionOrgSwitcher from '../src/views/attendance/AttendanceSessionOrgSwitcher.vue'

const tr = (en: string, _zh: string) => en

describe('AttendanceSessionOrgSwitcher', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  function mountSwitcher(props: {
    orgs: string[]
    modelValue: string
    hasUsableClaim: boolean
    tr?: (en: string, zh: string) => string
  }) {
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp({
      setup() {
        return () => h(AttendanceSessionOrgSwitcher as Component, {
          tr: props.tr ?? tr,
          orgs: props.orgs,
          modelValue: props.modelValue,
          hasUsableClaim: props.hasUsableClaim,
        })
      },
    })
    app.mount(container)
  }

  function hint(): string {
    return container?.querySelector('.attendance-session-org__hint')?.textContent ?? ''
  }

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
  })

  it('emits an explicit choice and never writes a punch/history orgId input', async () => {
    const modelValue = ref('')
    const changed: string[] = []
    container = document.createElement('div')
    document.body.appendChild(container)

    app = createApp({
      setup() {
        return () => h(AttendanceSessionOrgSwitcher as Component, {
          tr,
          orgs: ['default', 'tenant_42'],
          modelValue: modelValue.value,
          hasUsableClaim: false,
          'onUpdate:modelValue': (value: string) => {
            modelValue.value = value
          },
          onChange: (value: string) => {
            changed.push(value)
          },
        })
      },
    })
    app.mount(container)
    await nextTick()

    expect(container.querySelector('input[name="orgId"]')).toBeNull()
    expect(container.textContent).toContain('Choose an organization. The session will not invent one.')

    const select = container.querySelector('select[name="sessionOrgId"]') as HTMLSelectElement
    select.value = 'tenant_42'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()

    expect(changed).toEqual(['tenant_42'])
    expect(modelValue.value).toBe('tenant_42')
  })

  it('does not mention the Org ID filter for one selected organization', async () => {
    mountSwitcher({ orgs: ['org-a'], modelValue: 'org-a', hasUsableClaim: true })
    await nextTick()
    expect(hint()).not.toContain('Org ID filter')
    expect(hint()).toBe('Session organization.')

    app!.unmount()
    container!.remove()
    app = null
    container = null

    mountSwitcher({
      orgs: ['org-a'],
      modelValue: 'org-a',
      hasUsableClaim: true,
      tr: (_en, zh) => zh,
    })
    await nextTick()
    expect(hint()).not.toContain('组织 ID 筛选框')
    expect(hint()).toBe('会话组织。')
  })

  it('asks a claimless single member with no selection to choose an organization', async () => {
    mountSwitcher({ orgs: ['org-a'], modelValue: '', hasUsableClaim: false })
    await nextTick()
    expect(hint()).toBe('Choose an organization. The session will not invent one.')
  })

  it('keeps the punch-history Org ID hint when more than one organization is listed', async () => {
    mountSwitcher({ orgs: ['org-a', 'org-b'], modelValue: 'org-a', hasUsableClaim: true })
    await nextTick()
    expect(hint()).toContain('Punch history still uses the Org ID filter.')
  })
})
