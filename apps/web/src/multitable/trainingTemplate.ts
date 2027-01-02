import type { Component, InjectionKey } from 'vue'

// The host may supply an organization-wide template independently of sheet automations.
export const trainingTemplateKey: InjectionKey<Component | null> = Symbol('trainingTemplate')
