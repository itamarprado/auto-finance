import type { PrismaClient } from '../generated/prisma/client.ts'
import { sqlDate, dateText } from '../ledger/recurrence-calendar.ts'
import { FinancialInputError } from './invoices.ts'
import type { AccountInput, CardInput, HolderInput } from './ledger.ts'
import { withFinancialLock } from './transaction.ts'

export type HolderEdit = Pick<HolderInput, 'name'>
export type AccountEdit = Partial<Omit<AccountInput, 'id' | 'kind'>>
export type CardEdit = Partial<Omit<CardInput, 'id' | 'lastFour' | 'paymentAccountId'> & {
  lastFour: string | null
  paymentAccountId: string | null
}>

function editedId(value: string | null | undefined, current: string | null) {
  return value !== undefined && (value?.toLowerCase() ?? null) !== current
}

export async function editHolder(prisma: PrismaClient, workspaceId: string, id: string, edit: HolderEdit) {
  const { count } = await prisma.holder.updateMany({ where: { workspaceId, id }, data: { name: edit.name.trim() } })
  if (!count) throw new FinancialInputError('Titular não encontrado neste espaço.', 404)
  return true
}

export function editAccount(prisma: PrismaClient, workspaceId: string, id: string, edit: AccountEdit) {
  return withFinancialLock(prisma, workspaceId, async (transaction) => {
    const where = { workspaceId, id }
    const current = await transaction.account.findUnique({ where: { workspaceId_id: where } })
    if (!current) throw new FinancialInputError('Conta não encontrada neste espaço.', 404)

    const openingBalanceCents = edit.openingBalanceCents === undefined ? undefined : BigInt(edit.openingBalanceCents)
    const changesReference = editedId(edit.holderId, current.holderId)
      || (edit.openingDate !== undefined && edit.openingDate !== dateText(current.openingDate))
      || (openingBalanceCents !== undefined && openingBalanceCents !== current.openingBalanceCents)
    if (changesReference && await transaction.account.findFirst({
      where: { ...where, OR: [
        { ledgerEntries: { some: {} } }, { adjustments: { some: {} } }, { incomingAdjustments: { some: {} } },
        { cards: { some: {} } }, { importBatches: { some: {} } }, { recurrenceVersions: { some: {} } },
      ] }, select: { id: true },
    })) {
      throw new FinancialInputError('A conta tem movimentações ou vínculos. Titular e saldo de abertura ficam protegidos.', 409)
    }
    await transaction.account.updateMany({ where, data: {
      name: edit.name?.trim(), includeInBalance: edit.includeInBalance, holderId: edit.holderId,
      openingBalanceCents, openingDate: edit.openingDate === undefined ? undefined : sqlDate(edit.openingDate),
    } })
    return true
  })
}

export function editCard(prisma: PrismaClient, workspaceId: string, id: string, edit: CardEdit) {
  return withFinancialLock(prisma, workspaceId, async (transaction) => {
    const where = { workspaceId, id }
    const current = await transaction.card.findUnique({ where: { workspaceId_id: where } })
    if (!current) throw new FinancialInputError('Cartão não encontrado neste espaço.', 404)

    const changesReference = editedId(edit.holderId, current.holderId) || editedId(edit.paymentAccountId, current.paymentAccountId)
      || (edit.closingDay !== undefined && edit.closingDay !== current.closingDay)
      || (edit.dueDay !== undefined && edit.dueDay !== current.dueDay)
    if (changesReference && await transaction.card.findFirst({
      where: { ...where, OR: [
        { ledgerEntries: { some: {} } }, { plans: { some: {} } }, { adjustments: { some: {} } },
        { importBatches: { some: {} } }, { recurrenceVersions: { some: {} } },
      ] }, select: { id: true },
    })) {
      throw new FinancialInputError('O cartão tem movimentações ou vínculos. Titular, conta pagadora e ciclo ficam protegidos.', 409)
    }
    await transaction.card.updateMany({ where, data: {
      name: edit.name?.trim(), holderId: edit.holderId, paymentAccountId: edit.paymentAccountId, lastFour: edit.lastFour,
      limitCents: edit.limitCents === undefined ? undefined : BigInt(edit.limitCents),
      closingDay: edit.closingDay, dueDay: edit.dueDay,
    } })
    return true
  })
}
