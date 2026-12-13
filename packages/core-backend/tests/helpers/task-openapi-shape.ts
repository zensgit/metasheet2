import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import Ajv from 'ajv'

const document = JSON.parse(readFileSync(resolve(__dirname, '../../../openapi/dist/openapi.json'), 'utf8'))
const ajv = new Ajv({ strict: false, validateFormats: false })
ajv.addSchema(document, 'metasheet')

export function assertTaskResponse(method: string, path: string, status: number, body: unknown): void {
  const key = path.replaceAll('~', '~0').replaceAll('/', '~1')
  const verb = method.toLowerCase()
  const reference = document.paths[path]?.[verb]?.responses?.[status]?.$ref
  const response = reference ?? `#/paths/${key}/${verb}/responses/${status}`
  const validate = ajv.getSchema(`metasheet${response}/content/application~1json/schema`)
  if (!validate) throw new Error(`Missing response schema for ${method} ${path} ${status}`)
  if (!validate(body)) {
    const failures = validate.errors?.map(error => error.keyword).join(', ')
    throw new Error(`Response mismatch for ${method} ${path} ${status} (${failures})`)
  }
}
