import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Pool } from 'pg'
import type { sessionUser } from '../auth/sessions.ts'
import { balanceProjection } from '../database/balance-projection.ts'
import { getCash } from '../database/cash.ts'
import type { CashFilter } from '../database/cash.ts'
import { editAccount, editCard, editHolder } from '../database/catalog-edits.ts'
import type { AccountEdit, CardEdit, HolderEdit } from '../database/catalog-edits.ts'
import { addInstallment, addPayment, addRefund, addTransfer, FinancialInputError, getInvoices, listInvoiceCycles, reversePayment } from '../database/invoices.ts'
import type { InstallmentInput, PaymentInput, RefundInput, ReversalInput, TransferInput } from '../database/invoices.ts'
import { addAccount, addCard, addEntry, addHolder, getCatalog, getStatement } from '../database/ledger.ts'
import type { AccountInput, CardInput, EntryFilter, EntryInput, HolderInput } from '../database/ledger.ts'
import { addRecurrence, changeRecurrence, configureForecast, recurrenceCandidates, recurrenceReport, writeOccurrence } from '../database/recurrences.ts'
import type { ForecastSettingsInput, OccurrenceInput, SeriesInput, VersionInput } from '../database/recurrences.ts'
import { addSettlement, addSplit, listReceiptSources, listSplits, listSplitSources } from '../database/splits.ts'
import type { SettlementInput, SplitInput } from '../database/splits.ts'
import { findWorkspace } from '../database/workspaces.ts'
import { Prisma } from '../generated/prisma/client.ts'
import type { PrismaClient } from '../generated/prisma/client.ts'
import { classification, csvCell, privacyText } from './import-csv.ts'
import { registerImportRoutes } from './import-routes.ts'
import { addDays, todayInBrasilia } from './recurrence-calendar.ts'

interface WorkspaceParams {
  workspaceId: string
}

type RequireUser = (request: FastifyRequest, reply: FastifyReply) => ReturnType<typeof sessionUser>

const uuid = { type: 'string', pattern: '^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' }
const date = { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' }
const name = { type: 'string', minLength: 1, maxLength: 120 }
const editedName = { ...name, pattern: '\\S' }
const money = { type: 'integer', maximum: Number.MAX_SAFE_INTEGER }
const day = { type: 'integer', minimum: 1, maximum: 31 }
const openingBalanceCents = { ...money, minimum: -Number.MAX_SAFE_INTEGER }
const lastFour = { type: 'string', pattern: '^[0-9]{4}$' }
const limitCents = { ...money, minimum: 0 }
const entryKind = { type: 'string', enum: ['income', 'expense', 'purchase'] }
const cycleMonth = { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-01$' }
const description = { type: 'string', minLength: 1, maxLength: 160 }
const amountCents = { ...money, minimum: 1 }
const financialAmount = { id: uuid, amountCents, occurredOn: date }
const invoiceKey = { cardId: uuid, cycleMonth }
const page = { type: 'integer', minimum: 1, maximum: 1_000_000 }
const statementFilter = {
  type: 'object', additionalProperties: false, properties: {
    from: date, to: date, accountId: uuid, cardId: uuid, kind: { ...entryKind, enum: [...entryKind.enum, 'refund', 'reimbursement_in', 'reimbursement_out'] },
    search: { type: 'string', maxLength: 160 }, category: { type: 'string', maxLength: 80 },
    tag: { type: 'string', maxLength: 40 }, page,
  },
}

export const workspaceParamsSchema = {
  type: 'object',
  required: ['workspaceId'],
  properties: { workspaceId: uuid },
}

function bodySchema(properties: Record<string, object>, required: string[]) {
  return {
    bodyLimit: 4096,
    schema: {
      params: workspaceParamsSchema,
      body: { type: 'object', required, properties, additionalProperties: false },
    },
  }
}

function editSchema(properties: Record<string, object>) {
  const { bodyLimit, schema } = bodySchema(properties, [])
  return {
    bodyLimit,
    preValidation: async (request: FastifyRequest, reply: FastifyReply) => {
      const { body } = request
      if (body && typeof body === 'object' && Object.keys(body).some((key) => !Object.hasOwn(properties, key))) {
        return reply.code(400).send({ message: 'A edição contém campos que não podem ser alterados.' })
      }
    },
    schema: {
      params: { ...workspaceParamsSchema, required: ['workspaceId', 'id'], properties: { workspaceId: uuid, id: uuid } },
      body: { ...schema.body, minProperties: 1 },
    },
  }
}

function validDate(value: string): boolean {
  if (value.startsWith('0000')) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

function invalidDate(reply: FastifyReply) {
  return reply.code(422).send({ message: 'Confira as datas informadas.' })
}

function validPeriod({ from, to }: Pick<EntryFilter, 'from' | 'to'>): boolean {
  return (!from || validDate(from)) && (!to || validDate(to)) && (!from || !to || from <= to)
}

function decimalCents(value: string): string {
  const amount = BigInt(value)
  return `${amount / 100n},${(amount % 100n).toString().padStart(2, '0')}`
}

async function save(reply: FastifyReply, id: string, write: () => Promise<boolean>, status = 201) {
  try {
    if (await write()) return reply.code(status).send({ id })
    return reply.code(409).send({ message: 'O registro já foi recebido. Confira a lista antes de enviar novamente.' })
  } catch (error) {
    if (error instanceof FinancialInputError) return reply.code(error.status).send({ message: error.message })
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === 'P2003') return reply.code(422).send({ message: 'Selecione um vínculo deste espaço financeiro.' })
      const adapterError = error.meta?.driverAdapterError as { cause?: { originalCode?: string } } | undefined
      if (error.code === 'P2039' && adapterError?.cause?.originalCode === '23503') {
        return reply.code(422).send({ message: 'Selecione um vínculo deste espaço financeiro.' })
      }
      if (error.code === 'P2004' || (error.code === 'P2039' && adapterError?.cause?.originalCode === '23514')) {
        return reply.code(422).send({ message: 'Confira os campos do registro.' })
      }
    }
    throw error
  }
}

export function registerLedgerRoutes(routes: FastifyInstance, database: Pool, prisma: PrismaClient, requireUser: RequireUser): void {
  routes.register(async (ledger) => {
    ledger.addHook('preHandler', async (request, reply) => {
      const user = await requireUser(request, reply)
      if (!user) return reply
      const { workspaceId } = request.params as WorkspaceParams
      if (!await findWorkspace(prisma, user.id, workspaceId)) {
        return reply.code(404).send({ message: 'Espaço financeiro não encontrado.' })
      }
    })

    ledger.get<{ Params: WorkspaceParams }>('/ledger/catalog', {
      schema: { params: workspaceParamsSchema },
    }, (request) => getCatalog(database, prisma, request.params.workspaceId))

    registerImportRoutes(ledger, prisma)

    const terms = { id: uuid, amountCents, active: { type: 'boolean' },
      accountId: { anyOf: [uuid, { type: 'null' }] }, cardId: { anyOf: [uuid, { type: 'null' }] },
      endsOn: { anyOf: [date, { type: 'null' }] } }
    const series = { ...terms, name, startsOn: date,
      kind: { type: 'string', enum: ['subscription', 'expense', 'income'] },
      cadence: { type: 'string', enum: ['weekly', 'monthly', 'yearly'] } }
    const forecastSettings = {
      groupName: { anyOf: [{ type: 'string', maxLength: 80 }, { type: 'null' }] },
      variableAmount: { type: 'boolean' },
    }
    const version = { ...terms, effectiveOn: date }
    const exception = { id: uuid, scheduledOn: date, expectedOn: date, amountCents, entryId: uuid,
      confirmedCents: { ...money, minimum: 0 },
      action: { type: 'string', enum: ['adjust', 'skip', 'restore', 'link', 'confirm', 'unconfirm'] } }
    const reportSchema = {
      schema: { params: workspaceParamsSchema, querystring: {
        type: 'object', required: ['month'], additionalProperties: false, properties: { month: cycleMonth },
      } },
    }
    ledger.get<{ Params: WorkspaceParams; Querystring: { month: string } }>('/ledger/recurrences', reportSchema,
      ({ params, query }, reply) => validDate(query.month) ? recurrenceReport(prisma, params.workspaceId, query.month) : invalidDate(reply))
    ledger.get<{ Params: WorkspaceParams; Querystring: { month: string } }>('/ledger/expense-forecast', reportSchema,
      ({ params, query }, reply) => validDate(query.month) ? recurrenceReport(prisma, params.workspaceId, query.month, 'forecast') : invalidDate(reply))
    ledger.post<{ Params: WorkspaceParams; Body: ForecastSettingsInput }>('/ledger/expense-forecast-settings',
      bodySchema({ id: uuid, ...forecastSettings }, ['id', ...Object.keys(forecastSettings)]),
      ({ params, body }, reply) => save(reply, body.id, () => configureForecast(prisma, params.workspaceId, body)))
    ledger.get<{ Params: WorkspaceParams; Querystring: { id: string; scheduledOn: string; search?: string } }>('/ledger/recurrence-candidates', {
      schema: { params: workspaceParamsSchema, querystring: {
        type: 'object', required: ['id', 'scheduledOn'], additionalProperties: false,
        properties: { id: uuid, scheduledOn: date, search: { type: 'string', maxLength: 160 } },
      } },
    }, async ({ params, query }, reply) => {
      if (!validDate(query.scheduledOn)) return invalidDate(reply)
      try {
        return await recurrenceCandidates(prisma, params.workspaceId, query.id, query.scheduledOn, query.search)
      } catch (error) {
        if (error instanceof FinancialInputError) return reply.code(error.status).send({ message: error.message })
        throw error
      }
    })
    ledger.post<{ Params: WorkspaceParams; Body: SeriesInput }>('/ledger/recurrences', bodySchema({ ...series, ...forecastSettings }, Object.keys(series)),
      ({ params, body }, reply) => [body.startsOn, body.endsOn].every((value) => value === null || validDate(value))
        ? save(reply, body.id, () => addRecurrence(prisma, params.workspaceId, body)) : invalidDate(reply))
    ledger.post<{ Params: WorkspaceParams; Body: VersionInput }>('/ledger/recurrence-versions', bodySchema(version, Object.keys(version)),
      ({ params, body }, reply) => [body.effectiveOn, body.endsOn].every((value) => value === null || validDate(value))
        ? save(reply, body.id, () => changeRecurrence(prisma, params.workspaceId, body)) : invalidDate(reply))
    ledger.post<{ Params: WorkspaceParams; Body: OccurrenceInput }>('/ledger/recurrence-occurrences', bodySchema(exception, ['id', 'scheduledOn', 'action']),
      ({ params, body }, reply) => [body.scheduledOn, body.expectedOn].every((value) => value === undefined || validDate(value))
        ? save(reply, body.id, () => writeOccurrence(prisma, params.workspaceId, body)) : invalidDate(reply))

    const listFields = { page, search: { type: 'string', maxLength: 160 } }
    const paging = { type: 'object', additionalProperties: false, properties: listFields }
    const people = { fromHolderId: uuid, toHolderId: uuid }
    const origin = (types: string[]) => ({
      type: 'object', additionalProperties: false, required: ['id', 'source'],
      properties: { id: uuid, source: { type: 'string', enum: types } },
    })
    const items = (properties: Record<string, object>, required: string[], minItems: number) => ({
      type: 'array', minItems, maxItems: 25,
      items: { type: 'object', properties, required, additionalProperties: false },
    })
    ledger.get<{ Params: WorkspaceParams; Querystring: { page?: number } }>('/ledger/splits',
      { schema: { params: workspaceParamsSchema, querystring: paging } },
      ({ params, query }) => listSplits(prisma, params.workspaceId, query.page))
    ledger.get<{ Params: WorkspaceParams; Querystring: { page?: number; search?: string } }>('/ledger/split-sources',
      { schema: { params: workspaceParamsSchema, querystring: paging } },
      ({ params, query }) => listSplitSources(prisma, params.workspaceId, query))
    ledger.get<{ Params: WorkspaceParams; Querystring: Pick<SettlementInput, 'fromHolderId' | 'toHolderId'> & { page?: number; search?: string } }>(
      '/ledger/settlement-sources', { schema: { params: workspaceParamsSchema, querystring: {
        ...paging, required: Object.keys(people), properties: { ...listFields, ...people },
      } } }, ({ params, query }) => listReceiptSources(prisma, params.workspaceId, query))
    ledger.post<{ Params: WorkspaceParams; Body: SplitInput }>('/ledger/splits', bodySchema({
      id: uuid, origin: origin(['entry', 'plan']), payerId: uuid, mode: { type: 'string', enum: ['equal', 'fixed'] },
      shares: items({ holderId: uuid, amountCents }, ['holderId'], 2),
    }, ['id', 'origin', 'payerId', 'mode', 'shares']), ({ params, body }, reply) =>
      save(reply, body.id, () => addSplit(prisma, params.workspaceId, body)))
    ledger.post<{ Params: WorkspaceParams; Body: SettlementInput }>('/ledger/settlements', bodySchema({
      id: uuid, origin: origin(['entry', 'transfer']), ...people,
      allocations: items({ splitId: uuid, holderId: uuid, amountCents }, ['splitId', 'holderId', 'amountCents'], 1),
    }, ['id', 'origin', ...Object.keys(people), 'allocations']), ({ params, body }, reply) =>
      save(reply, body.id, () => addSettlement(prisma, params.workspaceId, body)))

    ledger.get<{ Params: WorkspaceParams; Querystring: EntryFilter }>('/ledger/entries', {
      schema: { params: workspaceParamsSchema, querystring: statementFilter },
    }, async (request, reply) => {
      const filter = request.query
      if (!validPeriod(filter)) return invalidDate(reply)
      return getStatement(database, request.params.workspaceId, filter)
    })

    ledger.get<{ Params: WorkspaceParams; Querystring: EntryFilter }>('/ledger/entries.csv', {
      schema: { params: workspaceParamsSchema, querystring: statementFilter },
    }, async (request, reply) => {
      if (!validPeriod(request.query)) return invalidDate(reply)
      const result = await getStatement(database, request.params.workspaceId, { ...request.query, page: 1 }, { pageSize: 5000 })
      if (result.count > 5000) return reply.code(422).send({ message: 'Reduza o período para exportar até 5000 registros.' })
      const rows = result.entries.map((entry) => [
        entry.occurredOn, privacyText(entry.description), decimalCents(entry.amountCents), entry.kind,
        privacyText(entry.instrumentName), privacyText(entry.holderName), privacyText(entry.category ?? ''), privacyText(entry.tags.join('|')),
      ].map(csvCell).join(';'))
      return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="extrato-auto-finance.csv"')
        .send(`\uFEFFdata;descricao;valor;tipo;origem;titular;categoria;tags\r\n${rows.join('\r\n')}\r\n`)
    })

    ledger.get<{ Params: WorkspaceParams; Querystring: { month: string } }>('/ledger/monthly', {
      schema: { params: workspaceParamsSchema, querystring: {
        type: 'object', required: ['month'], additionalProperties: false, properties: { month: cycleMonth },
      } },
    }, async (request, reply) => {
      const from = request.query.month
      if (!validDate(from)) return invalidDate(reply)
      const end = new Date(`${from}T00:00:00Z`)
      end.setUTCMonth(end.getUTCMonth() + 1, 0)
      const to = end.toISOString().slice(0, 10)
      const { workspaceId } = request.params
      const [statement, cash] = await Promise.all([
        getStatement(database, workspaceId, { from, to }, { pageSize: 0, byCategory: true }),
        getCash(prisma, workspaceId, { from, to }),
      ])
      return { from, to, statement, cash: { netCents: cash.netCents, paidCents: cash.paidCents, reimbursementNetCents: cash.reimbursementNetCents } }
    })

    ledger.post<{ Params: WorkspaceParams; Body: { id: string; category: string; tags: string[] } }>('/ledger/classifications',
      bodySchema({ id: uuid, category: { type: 'string', maxLength: 80 }, tags: {
        type: 'array', maxItems: 12, items: { type: 'string', maxLength: 40 },
      } }, ['id', 'category', 'tags']), async (request, reply) => {
        const { id, category, tags } = request.body
        try {
          const result = await prisma.ledgerEntry.updateMany({
            where: { workspaceId: request.params.workspaceId, id }, data: classification(category, tags),
          })
          if (result.count === 0) return reply.code(404).send({ message: 'Lançamento não encontrado.' })
          return { id }
        } catch (error) {
          if (error instanceof FinancialInputError) return reply.code(error.status).send({ message: error.message })
          throw error
        }
      })

    ledger.get<{ Params: WorkspaceParams; Querystring: { cycleMonth: string; cardId?: string } }>('/ledger/invoices', {
      schema: { params: workspaceParamsSchema, querystring: {
        type: 'object', required: ['cycleMonth'], additionalProperties: false, properties: invoiceKey,
      } },
    }, async (request, reply) => {
      if (!validDate(request.query.cycleMonth)) return invalidDate(reply)
      try {
        return await getInvoices(prisma, request.params.workspaceId, request.query.cycleMonth, request.query.cardId?.toLowerCase())
      } catch (error) {
        if (error instanceof FinancialInputError) return reply.code(error.status).send({ message: error.message })
        throw error
      }
    })

    ledger.get<{ Params: WorkspaceParams; Querystring: { from: string; to: string } }>('/ledger/invoice-cycles', {
      schema: { params: workspaceParamsSchema, querystring: {
        type: 'object', required: ['from', 'to'], additionalProperties: false,
        properties: { from: cycleMonth, to: cycleMonth },
      } },
    }, (request, reply) => {
      const { from, to } = request.query
      const monthIndex = (value: string) => Number(value.slice(0, 4)) * 12 + Number(value.slice(5, 7))
      if (!validDate(from) || !validDate(to) || from > to) return invalidDate(reply)
      if (monthIndex(to) - monthIndex(from) >= 60) {
        return reply.code(422).send({ message: 'Escolha um período de até 60 meses.' })
      }
      return listInvoiceCycles(prisma, request.params.workspaceId, from, to)
    })

    ledger.get<{ Params: WorkspaceParams; Querystring: CashFilter }>('/ledger/cash', {
      schema: { params: workspaceParamsSchema, querystring: {
        type: 'object', required: ['from', 'to'], additionalProperties: false,
        properties: { from: date, to: date, accountId: uuid, page },
      } },
    }, (request, reply) => {
      const { from, to } = request.query
      if (!validDate(from) || !validDate(to) || from > to) return invalidDate(reply)
      return getCash(prisma, request.params.workspaceId, request.query)
    })

    ledger.get<{ Params: WorkspaceParams; Querystring: { to: string } }>('/ledger/balance-projection', {
      schema: { params: workspaceParamsSchema, querystring: {
        type: 'object', required: ['to'], additionalProperties: false, properties: { to: date },
      } },
    }, ({ params, query }, reply) => {
      const today = todayInBrasilia()
      const horizonDays = 92
      if (!validDate(query.to)) return invalidDate(reply)
      if (query.to < today || query.to > addDays(today, horizonDays)) {
        return reply.code(422).send({ message: `Escolha uma data entre hoje e os próximos ${horizonDays} dias.` })
      }
      return balanceProjection(prisma, params.workspaceId, today, query.to)
    })

    function registerAdjustment<T extends { id: string; occurredOn: string; cycleMonth?: string; firstCycle?: string }>(
      resource: string, properties: Record<string, object>,
      write: (client: PrismaClient, workspaceId: string, input: T) => Promise<boolean>,
      optional: readonly string[] = [],
    ) {
      ledger.post<{ Params: WorkspaceParams; Body: T }>(`/ledger/${resource}`,
        bodySchema(properties, Object.keys(properties).filter((key) => !optional.includes(key))),
        (request, reply) => {
          const { params } = request
          const body = request.body as T
          if (![body.occurredOn, body.cycleMonth, body.firstCycle].every((value) => value === undefined || validDate(value))) {
            return invalidDate(reply)
          }
          return save(reply, body.id, () => write(prisma, params.workspaceId, body))
        })
    }

    registerAdjustment<InstallmentInput>('installments', {
      ...financialAmount, cardId: uuid, description, firstCycle: cycleMonth,
      installmentCount: { type: 'integer', minimum: 2, maximum: 60 },
    }, addInstallment, ['firstCycle'])
    registerAdjustment<PaymentInput>('payments', { ...financialAmount, ...invoiceKey, accountId: uuid }, addPayment)
    registerAdjustment<RefundInput>('refunds', {
      ...financialAmount, ...invoiceKey, chargeId: uuid, source: { type: 'string', enum: ['purchase', 'installment'] },
    }, addRefund)
    registerAdjustment<ReversalInput>('payment-reversals', { id: uuid, occurredOn: date, paymentId: uuid }, reversePayment)
    registerAdjustment<TransferInput>('transfers', {
      ...financialAmount, accountId: uuid, destinationId: uuid, description,
    }, addTransfer)

    ledger.post<{ Params: WorkspaceParams; Body: HolderInput }>('/ledger/holders',
      bodySchema({ id: uuid, name }, ['id', 'name']),
      (request, reply) => save(reply, request.body.id, () => addHolder(prisma, request.params.workspaceId, request.body)))

    ledger.patch<{ Params: WorkspaceParams & { id: string }; Body: HolderEdit }>('/ledger/holders/:id',
      editSchema({ name: editedName }), ({ params, body }, reply) =>
        save(reply, params.id, () => editHolder(prisma, params.workspaceId, params.id, body), 200))

    ledger.post<{ Params: WorkspaceParams; Body: AccountInput }>('/ledger/accounts',
      bodySchema({
        id: uuid, holderId: uuid, name, kind: { type: 'string', enum: ['bank', 'cash'] },
          openingBalanceCents,
        openingDate: date, includeInBalance: { type: 'boolean' },
      }, ['id', 'holderId', 'name', 'kind', 'openingBalanceCents', 'openingDate', 'includeInBalance']),
      async (request, reply) => {
        if (!validDate(request.body.openingDate)) return invalidDate(reply)
        return save(reply, request.body.id, () => addAccount(prisma, request.params.workspaceId, request.body))
      })

    ledger.patch<{ Params: WorkspaceParams & { id: string }; Body: AccountEdit }>('/ledger/accounts/:id',
      editSchema({ name: editedName, holderId: uuid, openingBalanceCents, openingDate: date, includeInBalance: { type: 'boolean' } }),
      ({ params, body }, reply) => body.openingDate !== undefined && !validDate(body.openingDate)
        ? invalidDate(reply) : save(reply, params.id, () => editAccount(prisma, params.workspaceId, params.id, body), 200))

    ledger.post<{ Params: WorkspaceParams; Body: CardInput }>('/ledger/cards',
      bodySchema({
        id: uuid, holderId: uuid, paymentAccountId: uuid, name,
          lastFour,
          limitCents, closingDay: day, dueDay: day,
      }, ['id', 'holderId', 'name', 'limitCents', 'closingDay', 'dueDay']),
      (request, reply) => save(reply, request.body.id, () => addCard(prisma, request.params.workspaceId, request.body)))

    ledger.patch<{ Params: WorkspaceParams & { id: string }; Body: CardEdit }>('/ledger/cards/:id',
      editSchema({
        name: editedName, holderId: uuid, limitCents, closingDay: day, dueDay: day,
        paymentAccountId: { anyOf: [uuid, { type: 'null' }] }, lastFour: { anyOf: [lastFour, { type: 'null' }] },
      }), ({ params, body }, reply) => save(reply, params.id, () => editCard(prisma, params.workspaceId, params.id, body), 200))

    ledger.post<{ Params: WorkspaceParams; Body: EntryInput }>('/ledger/entries',
      bodySchema({
        id: uuid, kind: entryKind, instrumentId: uuid,
        description, amountCents, occurredOn: date,
      }, ['id', 'kind', 'instrumentId', 'description', 'amountCents', 'occurredOn']),
      async (request, reply) => {
        if (!validDate(request.body.occurredOn)) return invalidDate(reply)
        return save(reply, request.body.id, () => addEntry(prisma, request.params.workspaceId, request.body))
      })
  }, { prefix: '/api/workspaces/:workspaceId' })
}
