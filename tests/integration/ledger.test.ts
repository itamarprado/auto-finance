import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../../src/server/app.ts'
import { createLocalAccount } from '../../src/server/auth/accounts.ts'
import { readConfig, readPostgresUrl } from '../../src/server/config.ts'
import { applyMigrations, loadMigrations } from '../../src/server/database/migrations.ts'
import { createPrismaClient } from '../../src/server/database/prisma.ts'

const migrator = new pg.Pool({
  connectionString: readPostgresUrl(
    { DATABASE_MIGRATION_URL: process.env.TEST_DATABASE_MIGRATION_URL }, 'DATABASE_MIGRATION_URL',
  ),
})
const provisioning = createPrismaClient(migrator)
const app = createApp(readConfig({ DATABASE_URL: process.env.TEST_DATABASE_URL }))
const local = { host: '127.0.0.1:3107', origin: 'http://127.0.0.1:3107' }
const password = 'Frase sintética exclusiva para o extrato'

async function fixture(displayName: string) {
  const username = `fixture_${randomUUID().replaceAll('-', '')}`
  const { workspaceId } = await createLocalAccount(provisioning, {
    username, displayName, workspaceName: displayName, password,
  })
  const login = await app.inject({
    method: 'POST', url: '/api/auth/login', headers: local, payload: { username, password },
  })
  expect(login.statusCode).toBe(204)
  const cookie = String(login.headers['set-cookie']).split(';')[0]
  return { url: `/api/workspaces/${workspaceId}/ledger`, headers: { ...local, cookie } }
}

let owner: Awaited<ReturnType<typeof fixture>>
let outsider: Awaited<ReturnType<typeof fixture>>
const holderId = randomUUID()
const secondHolderId = randomUUID()
const accountId = randomUUID()
const cardId = randomUUID()

function post(workspace: typeof owner, resource: string, payload: object) {
  return app.inject({ method: 'POST', url: `${workspace.url}/${resource}`, headers: workspace.headers, payload })
}

function get(workspace: typeof owner, resource: string) {
  return app.inject({ url: `${workspace.url}/${resource}`, headers: workspace.headers })
}

function patch(workspace: typeof owner, resource: string, payload: object, headers = workspace.headers) {
  return app.inject({ method: 'PATCH', url: `${workspace.url}/${resource}`, headers, payload })
}

beforeAll(async () => {
  await applyMigrations(migrator, await loadMigrations(new URL('../../database/migrations/', import.meta.url)))
  owner = await fixture('Espaço do extrato')
  outsider = await fixture('Outro espaço do extrato')
  for (const [id, name] of [[holderId, 'Titular da conta'], [secondHolderId, 'Titular do cartão']]) {
    expect((await post(owner, 'holders', { id, name })).statusCode).toBe(201)
  }
  expect((await post(owner, 'accounts', {
    id: accountId, holderId, name: 'Conta principal', kind: 'bank',
    openingBalanceCents: 100000, openingDate: '2020-02-01', includeInBalance: true,
  })).statusCode).toBe(201)
  expect((await post(owner, 'cards', {
    id: cardId, holderId: secondHolderId, name: 'Cartão de teste', lastFour: '0024',
    paymentAccountId: accountId, limitCents: 300000, closingDay: 24, dueDay: 6,
  })).statusCode).toBe(201)
})

afterAll(async () => {
  await provisioning.$disconnect()
  await Promise.all([app.close(), migrator.end()])
})

describe('cadastros e extrato', () => {
  it('calcula saldo e totais do filtro com valores exatos, usando titular e origem de cada linha', async () => {
    const drafts = [
      { id: randomUUID(), kind: 'income', instrumentId: accountId, description: 'Histórico anterior', amountCents: 9000, occurredOn: '2020-01-31' },
      { id: randomUUID(), kind: 'income', instrumentId: accountId, description: 'Receita de teste', amountCents: 20000, occurredOn: '2020-03-04' },
      { id: randomUUID(), kind: 'expense', instrumentId: accountId, description: 'Despesa de teste', amountCents: 3501, occurredOn: '2020-03-05' },
      { id: randomUUID(), kind: 'purchase', instrumentId: cardId, description: 'Compra de teste', amountCents: 2189, occurredOn: '2020-03-06' },
      { id: randomUUID(), kind: 'income', instrumentId: accountId, description: 'Receita futura', amountCents: 5000, occurredOn: '9999-04-01' },
    ]
    for (const draft of drafts) expect((await post(owner, 'entries', draft)).statusCode).toBe(201)

    const catalog = await get(owner, 'catalog')
    expect(catalog.statusCode).toBe(200)
    expect(catalog.json().accounts).toEqual([expect.objectContaining({ id: accountId, balanceCents: '116499' })])
    expect(catalog.json().cards).toEqual([expect.objectContaining({
      id: cardId, holderId: secondHolderId, lastFour: '0024', paymentAccountId: accountId,
    })])

    const period = await get(owner, 'entries?from=2020-03-01&to=2020-03-31')
    expect(period.statusCode).toBe(200)
    expect(period.json()).toMatchObject({ count: 3, incomeCents: '20000', expenseCents: '3501', purchaseCents: '2189' })
    expect(period.json().entries).toMatchObject([
      { instrumentName: 'Cartão de teste', holderName: 'Titular do cartão', amountCents: '2189' },
      { instrumentName: 'Conta principal', holderName: 'Titular da conta', amountCents: '3501' },
      { instrumentName: 'Conta principal', holderName: 'Titular da conta', amountCents: '20000' },
    ])
    const cardOnly = await get(owner, `entries?cardId=${cardId}&search=compra`)
    expect(cardOnly.json()).toMatchObject({ count: 1, expenseCents: '0', purchaseCents: '2189' })
    const expenses = await get(owner, `entries?accountId=${accountId}&kind=expense`)
    expect(expenses.json()).toMatchObject({ count: 1, expenseCents: '3501', purchaseCents: '0' })
  })

  it('recusa acesso fora do espaço, vínculo de outro espaço e gravação sem origem', async () => {
    const noSession = await app.inject({ url: `${owner.url}/catalog`, headers: local })
    expect(noSession.statusCode).toBe(401)
    const otherSession = await app.inject({ url: `${owner.url}/catalog`, headers: outsider.headers })
    expect(otherSession.statusCode).toBe(404)
    expect(otherSession.headers['cache-control']).toBe('no-store')
    const wrongLink = await post(outsider, 'entries', {
      id: randomUUID(), kind: 'purchase', instrumentId: cardId, description: 'Registro sintético',
      amountCents: 10, occurredOn: '2020-04-01',
    })
    expect(wrongLink.statusCode).toBe(422)
    const noOrigin = await app.inject({
      method: 'POST', url: `${owner.url}/holders`, headers: { host: local.host, cookie: owner.headers.cookie },
      payload: { id: randomUUID(), name: 'Titular sintético' },
    })
    expect(noOrigin.statusCode).toBe(403)
    expect((await get(outsider, 'entries')).json()).toMatchObject({ count: 0, entries: [] })
  })

  it('recusa datas inválidas e finais de cartão com mais de quatro dígitos', async () => {
    expect((await get(owner, 'entries?from=2020-02-30')).statusCode).toBe(422)
    expect((await get(owner, 'entries?from=2020-04-01&to=2020-03-01')).statusCode).toBe(422)
    const invalidCard = await post(owner, 'cards', {
      id: randomUUID(), holderId, name: 'Cartão sintético', lastFour: '00000',
      limitCents: 9999, closingDay: 5, dueDay: 10,
    })
    expect(invalidCard.statusCode).toBe(400)
  })

  it('corrige cadastros e preserva os vínculos e as faturas já registradas', async () => {
    const workspace = await fixture('Edição de cadastros')
    const holder = randomUUID()
    const account = randomUUID()
    const card = randomUUID()
    const create = async (resource: string, data: object) => {
      const response = await post(workspace, resource, data)
      expect(response.statusCode, response.body).toBe(201)
    }
    await create('holders', { id: holder, name: 'Titular inicial' })
    await create('accounts', { id: account, holderId: holder, name: 'Conta inicial', kind: 'bank',
      openingBalanceCents: 40000, openingDate: '2024-01-01', includeInBalance: true })
    await create('cards', { id: card, holderId: holder, name: 'Cartão inicial', lastFour: '0123',
      limitCents: 100000, closingDay: 15, dueDay: 20 })
    expect((await patch(workspace, `accounts/${account}`, { openingBalanceCents: -1000, openingDate: '2024-02-01' })).statusCode).toBe(200)
    expect((await patch(workspace, `cards/${card}`, { closingDay: 19, paymentAccountId: account, lastFour: null })).statusCode).toBe(200)
    await create('entries', { id: randomUUID(), kind: 'purchase', instrumentId: card,
      description: 'Compra preservada', amountCents: 1100, occurredOn: '2024-02-18' })
    await create('entries', { id: randomUUID(), kind: 'income', instrumentId: account,
      description: 'Receita preservada', amountCents: 3400, occurredOn: '2024-02-18' })
    expect((await patch(workspace, `holders/${holder}`, { name: 'Titular corrigido' })).statusCode).toBe(200)
    expect((await patch(workspace, `accounts/${account}`, { name: 'Caixa', includeInBalance: false })).statusCode).toBe(200)
    expect((await patch(workspace, `cards/${card}`, { name: 'Crédito', limitCents: 150000, closingDay: 19 })).statusCode).toBe(200)
    expect((await patch(workspace, `accounts/${account}`, { openingBalanceCents: 0 })).statusCode).toBe(409)
    expect((await patch(workspace, `cards/${card}`, { closingDay: 17, name: 'Alteração conflitante' })).statusCode).toBe(409)
    expect((await get(workspace, 'catalog')).json()).toMatchObject({
      holders: [{ id: holder, name: 'Titular corrigido' }],
      accounts: [{ id: account, holderId: holder, name: 'Caixa', includeInBalance: false, balanceCents: '2400' }],
      cards: [{ id: card, holderId: holder, paymentAccountId: account, name: 'Crédito', lastFour: null, limitCents: '150000' }],
    })
    expect((await get(workspace, 'entries?from=2024-02-01&to=2024-02-29')).json()).toMatchObject({
      count: 2, entries: expect.arrayContaining([
        expect.objectContaining({ holderName: 'Titular corrigido', instrumentName: 'Crédito', amountCents: '1100' }),
        expect.objectContaining({ holderName: 'Titular corrigido', instrumentName: 'Caixa', amountCents: '3400' }),
      ]),
    })
    const invoices = await get(workspace, 'invoices?cycleMonth=2024-02-01')
    expect(invoices.json()).toMatchObject({ summaries: [{ cardId: card, holderName: 'Titular corrigido',
      closingOn: '2024-02-19', dueOn: '2024-02-20', chargeCents: '1100' }] })
  })

  it('protege as edições com sessão, origem local e vínculos do próprio espaço', async () => {
    expect((await patch(owner, `holders/${holderId}`, { name: 'Outro nome' }, outsider.headers)).statusCode).toBe(404)
    expect((await patch(outsider, `holders/${holderId}`, { name: 'Outro nome' })).statusCode).toBe(404)
    expect((await patch(owner, `holders/${holderId}`, { name: 'Outro nome' }, { ...owner.headers, origin: 'https://example.com' })).statusCode).toBe(403)
    expect((await patch(owner, `holders/${holderId}`, { name: 'Outro nome' }, { ...local, cookie: '' })).statusCode).toBe(401)
    expect((await patch(owner, `accounts/${accountId}`, { kind: 'cash', name: 'Mudança inválida' })).statusCode).toBe(400)
    expect((await patch(owner, `accounts/${accountId}`, {})).statusCode).toBe(400)
    const foreignAccount = randomUUID()
    const receiptHolder = randomUUID()
    expect((await post(outsider, 'holders', { id: receiptHolder, name: 'Titular externo' })).statusCode).toBe(201)
    expect((await post(outsider, 'accounts', { id: foreignAccount, holderId: receiptHolder, name: 'Conta externa', kind: 'bank',
      openingBalanceCents: 0, openingDate: '2024-03-01', includeInBalance: false })).statusCode).toBe(201)
    const card = randomUUID()
    expect((await post(owner, 'cards', { id: card, holderId, name: 'Cartão novo', limitCents: 1000, closingDay: 2, dueDay: 8 })).statusCode).toBe(201)
    expect((await patch(owner, `cards/${card}`, { paymentAccountId: foreignAccount })).statusCode).toBe(422)
  })

  it('serializa a mudança de saldo de abertura com o primeiro lançamento da conta', async () => {
    const workspace = await fixture('Primeiro lançamento concorrente')
    const holder = randomUUID()
    const account = randomUUID()
    expect((await post(workspace, 'holders', { id: holder, name: 'Titular da conta nova' })).statusCode).toBe(201)
    expect((await post(workspace, 'accounts', { id: account, holderId: holder, kind: 'bank', name: 'Conta nova',
      openingBalanceCents: 1000, openingDate: '2020-01-01', includeInBalance: true })).statusCode).toBe(201)

    const [entry, edit] = await Promise.all([
      post(workspace, 'entries', { id: randomUUID(), kind: 'income', instrumentId: account,
        description: 'Receita concorrente', amountCents: 750, occurredOn: '2020-01-02' }),
      patch(workspace, `accounts/${account}`, { openingBalanceCents: 2500 }),
    ])
    expect(entry.statusCode).toBe(201)
    expect([200, 409]).toContain(edit.statusCode)
    expect((await get(workspace, 'catalog')).json().accounts).toMatchObject([
      { id: account, balanceCents: edit.statusCode === 200 ? '3250' : '1750' },
    ])
  })

  it('preserva restrições do banco e trata pontuação nos registros e filtros como texto literal', async () => {
    expect((await post(owner, 'holders', { id: randomUUID(), name: '   ' })).statusCode).toBe(422)

    const description = "Mercado d'Ávila (10%)"
    const created = await post(owner, 'entries', {
      id: randomUUID(), kind: 'expense', instrumentId: accountId, description,
      amountCents: 1000, occurredOn: '2020-06-01',
    })
    expect(created.statusCode).toBe(201)

    const result = await get(owner, `entries?search=${encodeURIComponent("'Ávila (10%)")}`)
    expect(result.statusCode).toBe(200)
    expect(result.json()).toMatchObject({ count: 1, entries: [{ description }] })
    expect((await get(owner, 'entries?search=%25')).json()).toMatchObject({ count: 1 })
  })

  it('grava uma vez em reenvios concorrentes e preserva lançamentos legítimos iguais', async () => {
    const entry = {
      id: randomUUID(), kind: 'expense', instrumentId: accountId, description: 'Paginação sintética',
      amountCents: 101, occurredOn: '2021-01-01',
    }
    const sent = await Promise.all([post(owner, 'entries', entry), post(owner, 'entries', entry)])
    expect(sent.map((result) => result.statusCode).sort()).toEqual([201, 409])
    const additional = await Promise.all(Array.from({ length: 25 }, () => post(owner, 'entries', { ...entry, id: randomUUID() })))
    expect(additional.every((result) => result.statusCode === 201)).toBe(true)
    const first = (await get(owner, 'entries?from=2021-01-01&to=2021-01-01')).json()
    const next = (await get(owner, 'entries?from=2021-01-01&to=2021-01-01&page=2')).json()
    expect(first).toMatchObject({ count: 26, expenseCents: '2626', page: 1 })
    expect(next).toMatchObject({ count: 26, expenseCents: '2626', page: 2 })
    expect(first.entries).toHaveLength(25)
    expect(next.entries).toHaveLength(1)
    expect(new Set([...first.entries, ...next.entries].map((item) => item.id)).size).toBe(26)
  })
})
