import { defineConfig } from '@playwright/test'
import shared, { editingTests } from './playwright.config'

export default defineConfig({
  ...shared,
  testMatch: editingTests,
  testIgnore: [],
  forbidOnly: true,
})
