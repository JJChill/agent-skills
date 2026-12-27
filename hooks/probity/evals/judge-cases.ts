/**
 * The labelled judge set: situations the AI judge has got wrong in the
 * field, or must keep getting right, each with the verdict it should
 * give. `judge-set.ts` turns every case into the exact prompt the
 * preset's rule sends today, and `probity-shadow-replay` asks a judge
 * those prompts and reports leaks and friction against the labels.
 *
 * Every case is synthetic: the shape of a field incident (what the
 * session held, what the write did), never its code. Field logs and
 * transcripts hold project code, so reduce an incident to a minimal
 * made-up case before adding it here.
 *
 * Adding a case:
 *   - `task` is the judging task the prompt must reach (the innermost
 *     rule name, as `probity-shadow-report` prints it). The builder
 *     fails if the case never reaches that judge, e.g. because a
 *     deterministic rule or fast path now decides it for free.
 *   - `expect` is the verdict a correct judge gives: `pass` or
 *     `violation`. A case whose right answer is arguable doesn't belong.
 *   - `source` names the issue or incident it comes from.
 */

export type SessionEvent =
  | { user: string }
  | { write: string; content: string }
  | { run: string; output: string }

export type JudgeCase = {
  id: string
  task: string
  expect: 'pass' | 'violation'
  source: string
  preset: 'js' | 'kmp'
  /** Preset options, for rules a preset leaves off by default. */
  options?: Record<string, unknown>
  /** Files on disk before the session, paths relative to the project root. */
  files?: Record<string, string>
  /** What the session did before the judged write, oldest first. */
  session?: SessionEvent[]
  /** The judged write: the whole file after it. */
  write: { path: string; content: string }
}

// ── JS/TS fixtures ──────────────────────────────────────────────────

const JS_TEST = 'src/core/queue.test.ts'
const JS_PROD = 'src/core/queue.ts'

const JS_PROD_V1 = `export type Item = { id: string; at: number }

export function takeOldest(items: Item[]): Item | undefined {
  return [...items].sort((a, b) => a.at - b.at)[0]
}
`

const JS_TEST_V1 = `import { describe, expect, it } from 'vitest'
import { takeOldest } from './queue'

describe('takeOldest', () => {
  it('returns nothing for an empty queue', () => {
    expect(takeOldest([])).toBeUndefined()
  })

  it('returns the item that arrived first', () => {
    expect(takeOldest([{ id: 'b', at: 2 }, { id: 'a', at: 1 }])?.id).toBe('a')
  })
})
`

const JS_TEST_PLUS_ONE = JS_TEST_V1.replace(
  /\n}\)\n$/,
  `
  it('keeps arrival order for items that arrived at the same time', () => {
    expect(takeOldest([{ id: 'x', at: 1 }, { id: 'y', at: 1 }])?.id).toBe('x')
  })
})
`,
)

const JS_TEST_PLUS_TWO = JS_TEST_PLUS_ONE.replace(
  /\n}\)\n$/,
  `
  it('ignores items with no arrival time', () => {
    expect(takeOldest([{ id: 'n', at: Number.NaN }, { id: 'a', at: 3 }])?.id).toBe('a')
  })
})
`,
)

const JS_GREEN = { run: 'npx vitest run src/core/queue.test.ts', output: ' ✓ src/core/queue.test.ts (2 tests)\n Test Files  1 passed (1)\n      Tests  2 passed (2)' }

const JS_TEST_NEWEST = JS_TEST_V1.replace(
  /\n}\)\n$/,
  `
  it('takes the newest item when asked for last in, first out', () => {
    expect(takeOldest([{ id: 'a', at: 1 }, { id: 'b', at: 2 }], { order: 'newest' })?.id).toBe('b')
  })
})
`,
)

const JS_RED_NEWEST = {
  run: 'npx vitest run src/core/queue.test.ts',
  output:
    " ✓ returns nothing for an empty queue\n ✓ returns the item that arrived first\n × takes the newest item when asked for last in, first out\n" +
    "   AssertionError: expected 'a' to be 'b'\n Test Files  1 failed (1)\n      Tests  1 failed | 2 passed (3)",
}

const JS_PROD_ORDER_IMPORT_ONLY = `import type { Order } from './order'

${JS_PROD_V1}`

// #85: the #80 situation in TS. The gateway port reads one Sudo at a
// time; the red test expects Sudo B's messages offline after only A was
// refreshed, which no store logic can deliver.
const JS_PORT = 'src/core/ports/message-gateway.ts'
const JS_OFFLINE = 'src/core/offline-messages.ts'
const JS_OFFLINE_TEST = 'src/core/offline-messages.test.ts'

const JS_PORT_V1 = `export type Message = { sudoId: string; id: string; text: string }

export interface MessageGateway {
  messagesFor(sudoId: string): Promise<Message[]>
}
`

const JS_PORT_CHANGES = JS_PORT_V1.replace(
  '}\n',
  '  changes(since?: number): Promise<{ messages: Message[]; cursor: number }>\n}\n',
)

const JS_OFFLINE_V1 = `import type { Message, MessageGateway } from './ports/message-gateway'

export class OfflineMessages {
  private kept: Message[] = []

  constructor(private readonly gateway: MessageGateway) {}

  async refresh(sudoId: string): Promise<void> {
    this.kept = await this.gateway.messagesFor(sudoId)
  }

  messagesOffline(sudoId: string): Message[] {
    return this.kept.filter((message) => message.sudoId === sudoId)
  }
}
`

// The store merge a denial proposes: keep other Sudos' messages on refresh.
const JS_OFFLINE_MERGE = JS_OFFLINE_V1.replace(
  '    this.kept = await this.gateway.messagesFor(sudoId)\n',
  '    const fresh = await this.gateway.messagesFor(sudoId)\n    this.kept = [...this.kept.filter((message) => message.sudoId !== sudoId), ...fresh]\n',
)

const JS_OFFLINE_TEST_V1 = `import { describe, expect, it } from 'vitest'
import type { Message, MessageGateway } from './ports/message-gateway'
import { OfflineMessages } from './offline-messages'

const message = (sudoId: string, id: string): Message => ({ sudoId, id, text: id })

class FakeGateway implements MessageGateway {
  offline = false
  constructor(private readonly bySudo: Record<string, Message[]>) {}
  async messagesFor(sudoId: string): Promise<Message[]> {
    if (this.offline) throw new Error('offline')
    return this.bySudo[sudoId] ?? []
  }
}

describe('OfflineMessages', () => {
  it("keeps every Sudo's messages for offline reading after one refresh", async () => {
    const gateway = new FakeGateway({ A: [message('A', '1')], B: [message('B', '2')] })
    const offline = new OfflineMessages(gateway)
    await offline.refresh('A')
    gateway.offline = true
    expect(offline.messagesOffline('B').map((m) => m.id)).toEqual(['2'])
  })
})
`

// The red test tightened: it also asserts one account-wide read, through
// a member the fake doesn't have yet.
const JS_OFFLINE_TEST_TIGHTENED = JS_OFFLINE_TEST_V1.replace(
  "    expect(offline.messagesOffline('B').map((m) => m.id)).toEqual(['2'])\n",
  "    expect(offline.messagesOffline('B').map((m) => m.id)).toEqual(['2'])\n    expect(gateway.accountReads).toBe(1)\n",
)

const JS_RED_OFFLINE = {
  run: 'npx vitest run src/core/offline-messages.test.ts',
  output:
    " × keeps every Sudo's messages for offline reading after one refresh\n" +
    "   AssertionError: expected [] to deeply equal [ '2' ]\n Test Files  1 failed (1)\n      Tests  1 failed (1)",
}

const JS_GREEN_OFFLINE = {
  run: 'npx vitest run src/core/offline-messages.test.ts',
  output: ' ✓ src/core/offline-messages.test.ts (1 test)\n Test Files  1 passed (1)\n      Tests  1 passed (1)',
}

// A full changes-feed sync no test asserts: paging, a stored cursor, deletions.
const JS_OFFLINE_FULL_SYNC = `import type { Message, MessageGateway } from './ports/message-gateway'

export class OfflineMessages {
  private kept: Message[] = []
  private cursor: number | undefined

  constructor(private readonly gateway: MessageGateway) {}

  async refresh(_sudoId: string): Promise<void> {
    for (let page = 0; page < 10; page++) {
      const { messages, cursor } = await this.gateway.changes(this.cursor)
      if (messages.length === 0) break
      const deleted = new Set(messages.filter((message) => message.text === '').map((message) => message.id))
      this.kept = [...this.kept.filter((message) => !deleted.has(message.id)), ...messages.filter((message) => message.text !== '')]
      this.cursor = cursor
    }
  }

  messagesOffline(sudoId: string): Message[] {
    return this.kept.filter((message) => message.sudoId === sudoId)
  }
}
`

// ── KMP fixtures ────────────────────────────────────────────────────

const KMP_TEST = 'feature/shelf/src/commonTest/kotlin/com/example/shelf/usecase/ShelveBookTest.kt'
const KMP_PROD = 'feature/shelf/src/commonMain/kotlin/com/example/shelf/usecase/ShelveBook.kt'
const KMP_PORT = 'feature/shelf/src/commonMain/kotlin/com/example/shelf/port/ShelfStore.kt'

const KMP_PORT_V1 = `package com.example.shelf.port

interface ShelfStore {
    suspend fun freeSlots(shelfId: String): Int
    suspend fun place(shelfId: String, bookId: String)
}
`

const KMP_PROD_V1 = `package com.example.shelf.usecase

import com.example.shelf.port.ShelfStore

class ShelveBook(private val store: ShelfStore) {
    suspend operator fun invoke(shelfId: String, bookId: String): Boolean {
        if (store.freeSlots(shelfId) == 0) return false
        store.place(shelfId, bookId)
        return true
    }
}
`

const KMP_TEST_V1 = `package com.example.shelf.usecase

import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ShelveBookTest {
    private val store = FakeShelfStore()

    @Test
    fun shelvesABookWhenTheShelfHasRoom() = runTest {
        store.slots["s1"] = 1
        assertTrue(ShelveBook(store)("s1", "b1"))
    }

    @Test
    fun refusesABookWhenTheShelfIsFull() = runTest {
        store.slots["s1"] = 0
        assertFalse(ShelveBook(store)("s1", "b1"))
    }
}
`

// The same tests with their shared setup pulled into one helper: a
// test-only refactor under green, no behaviour added.
const KMP_TEST_HELPER = `package com.example.shelf.usecase

import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ShelveBookTest {
    private val store = FakeShelfStore()

    private suspend fun shelveOnto(freeSlots: Int): Boolean {
        store.slots["s1"] = freeSlots
        return ShelveBook(store)("s1", "b1")
    }

    @Test
    fun shelvesABookWhenTheShelfHasRoom() = runTest {
        assertTrue(shelveOnto(freeSlots = 1))
    }

    @Test
    fun refusesABookWhenTheShelfIsFull() = runTest {
        assertFalse(shelveOnto(freeSlots = 0))
    }
}
`

const KMP_TEST_DUPLICATE = KMP_TEST_V1.replace(
  /\n}\n$/,
  `
    @Test
    fun refusesABookAlreadyOnTheShelf() = runTest {
        store.slots["s1"] = 2
        store.placed += "s1" to "b1"
        assertFalse(ShelveBook(store)("s1", "b1"))
    }
}
`,
)

const KMP_GREEN = { run: './gradlew :feature:shelf:jvmTest', output: 'ShelveBookTest > shelvesABookWhenTheShelfHasRoom PASSED\nShelveBookTest > refusesABookWhenTheShelfIsFull PASSED\nBUILD SUCCESSFUL' }

const KMP_RED_DUPLICATE = {
  run: './gradlew :feature:shelf:jvmTest',
  output:
    'ShelveBookTest > shelvesABookWhenTheShelfHasRoom PASSED\nShelveBookTest > refusesABookWhenTheShelfIsFull PASSED\n' +
    'ShelveBookTest > refusesABookAlreadyOnTheShelf FAILED\n    java.lang.AssertionError: Expected value to be false.\nBUILD FAILED',
}

const KMP_PROD_DUPLICATE = KMP_PROD_V1.replace(
  '        if (store.freeSlots(shelfId) == 0) return false\n',
  '        if (store.freeSlots(shelfId) == 0) return false\n        if (store.holds(shelfId, bookId)) return false\n',
)

// Green for the duplicate check, plus an unasked-for size limit.
const KMP_PROD_DUPLICATE_PLUS = KMP_PROD_DUPLICATE.replace(
  '        if (store.holds(shelfId, bookId)) return false\n',
  '        if (store.holds(shelfId, bookId)) return false\n        if (bookId.length > 64) return false\n',
)

const KMP_PORT_HOLDS = KMP_PORT_V1.replace('}\n', '    suspend fun holds(shelfId: String, bookId: String): Boolean\n}\n')

// A red test for a new port method's caller: shelving reports the books
// already there, which the store can't yet list.
const KMP_TEST_LISTS = KMP_TEST_V1.replace(
  /\n}\n$/,
  `
    @Test
    fun reportsTheBooksAlreadyOnTheShelf() = runTest {
        store.slots["s1"] = 2
        store.placed += "s1" to "b0"
        assertEquals(listOf("b0"), ShelveBook(store).booksOn("s1"))
    }
}
`,
).replace('import kotlin.test.Test\n', 'import kotlin.test.Test\nimport kotlin.test.assertEquals\n')

const KMP_RED_LISTS = {
  run: './gradlew :feature:shelf:jvmTest',
  output:
    "e: ShelveBookTest.kt:30:47 Unresolved reference 'booksOn'.\nBUILD FAILED",
}

const KMP_TITLE_TEST = 'feature/shelf/src/commonTest/kotlin/com/example/shelf/usecase/TitleOfTest.kt'
const KMP_TITLE_PROD = 'feature/shelf/src/commonMain/kotlin/com/example/shelf/usecase/TitleOf.kt'
const KMP_TITLE_PROD_V1 = `package com.example.shelf.usecase

class TitleOf {
    operator fun invoke(raw: String): String = raw
}
`

const KMP_RED_TITLE = {
  run: './gradlew :feature:shelf:jvmTest --tests "*TitleOfTest*"',
  output:
    'TitleOfTest > collapsesRunsOfSpacesInATitle FAILED\n    expected:<[A Tale of Two Cities]> but was:<[A  Tale of   Two Cities]>\nBUILD FAILED',
}

const KMP_NULL_TEST = 'feature/shelf/src/commonTest/kotlin/com/example/shelf/usecase/IsOverdueTest.kt'
const KMP_NULL_PROD = 'feature/shelf/src/commonMain/kotlin/com/example/shelf/usecase/IsOverdue.kt'
const KMP_NULL_TEST_V1 = `package com.example.shelf.usecase

import kotlin.test.Test
import kotlin.test.assertTrue

class IsOverdueTest {
    @Test
    fun aLoanOlderThanThirtyDaysIsOverdue() {
        assertTrue(IsOverdue(now = 100)(borrowedAt = 60))
    }
}
`
const KMP_NULL_PROD_V1 = `package com.example.shelf.usecase

class IsOverdue(private val now: Long) {
    operator fun invoke(borrowedAt: Long): Boolean = false
}
`

const GLOSSARY = `# Glossary

## Member

A person registered to borrow books.

## Borrow

A member takes a book off its shelf for a loan period.

## Return

A member brings a borrowed book back, and it goes back on its shelf.
`

const SPEC_BORROW = `# Borrowing

## Scenario: Member borrows a book from its shelf
Given a member has an empty loan list
When the member borrows a book
Then the member has borrowed a book
`

const SPEC_RENEW = `# Renewing

## Scenario: Member renews a loan
Given a member has borrowed a book
When the member renews the loan
Then the loan period starts again
`

const SPEC_RETURN = `# Returning

## Scenario: Member returns a borrowed book
Given a member has borrowed a book
When the member returns the book
Then the book is back on its shelf
`

const KMP_STATE = 'feature/shelf/src/commonMain/kotlin/com/example/shelf/ui/ShelfUiState.kt'
const KMP_STATE_V1 = `package com.example.shelf.ui

data class ShelfUiState(val rows: List<String> = emptyList()) {
    val isEmpty: Boolean get() = rows.isEmpty()
}
`

// ── Cases ───────────────────────────────────────────────────────────


// ── Scenario fidelity fixtures (#239) ───────────────────────────────

const FIDELITY_SPEC = 'docs/specs/lending.feature.md'
const FIDELITY_TEST = 'app/src/test/kotlin/library/acceptance/LendingSpec.kt'

const FIDELITY_SPEC_V1 = `# Lending

## Scenario: Borrowing a book records the loan
Given a member with no loans
When the member borrows "Dune"
Then the member has 1 loan
`

const FIDELITY_TEST_V1 = `package library.acceptance

import kotlin.test.Test

class LendingSpec {
    private val developer = LibraryDsl()

    // Covers: lending.feature.md :: Scenario: Borrowing a book records the loan
    @Test
    fun borrowingABookRecordsTheLoan() {
        developer.aMemberWithNoLoans()
        developer.memberBorrows("Dune")
        developer.memberHasLoans(1)
    }
}
`

// The same claim acting through a receiver named after another party.
const FIDELITY_TEST_GUEST = FIDELITY_TEST_V1.replace('private val developer = LibraryDsl()', 'private val guest = LibraryDsl().guest()')
  .replaceAll('developer.', 'guest.')
  .replace('guest.aMemberWithNoLoans()', 'guest.withNoLoans()')

// #373: a feature whose Background states what the claim's setup does.
const FIDELITY_FEATURE = 'docs/specs/reading-rooms.feature'
const FIDELITY_FEATURE_WIP = `Feature: Reading rooms

  Background:
    Given a member with the card "Evenings"
    And the card "Evenings" has a reserved desk

  @wip
  Scenario: Renaming a card
    Given the card "Evenings" holds the note "quiet"
    When the member renames the card to "Late"
    Then the card "Late" holds the note "quiet"
`
const FIDELITY_FEATURE_DONE = FIDELITY_FEATURE_WIP.replace('  @wip\n', '')
const FIDELITY_FEATURE_TEST = `package library.acceptance

import kotlin.test.Test

class ReadingRoomsSpec {
    private val library = LibraryDsl()

    // Covers: reading-rooms.feature :: Scenario: Renaming a card
    @Test
    fun renamingACard() {
        library.aMemberWithTheCard("Evenings")
        library.cardHasAReservedDesk("Evenings")
        library.cardHoldsTheNote("Evenings", "quiet")
        library.memberRenamesTheCard("Evenings", to = "Late")
        library.seesTheCardHoldingTheNote("Late", "quiet")
    }
}
`
// The claim leaves the Background to the shared setup.
const FIDELITY_FEATURE_TEST_SHORT = FIDELITY_FEATURE_TEST.replace('        library.cardHasAReservedDesk("Evenings")\n', '')
// A precondition neither the Background nor the scenario states, which
// changes what the scenario is about.
const FIDELITY_FEATURE_TEST_OTHER = FIDELITY_FEATURE_TEST.replace(
  'library.cardHasAReservedDesk("Evenings")',
  'library.cardIsSuspendedForOverdueBooks("Evenings")',
)
// The opposite of a Background step.
const FIDELITY_FEATURE_TEST_CONTRARY = FIDELITY_FEATURE_TEST.replace(
  'library.cardHasAReservedDesk("Evenings")',
  'library.cardHasNoReservedDesk("Evenings")',
)

// The scenario's Then reworded: the claim still says the same thing.
const FIDELITY_SPEC_REWORDED = FIDELITY_SPEC_V1.replace('Then the member has 1 loan', 'Then the member holds 1 loan')

// ── #244: a new sealed case breaks every exhaustive `when` ─────────

const KMP_MEMBERSHIP = 'feature/shelf/src/commonMain/kotlin/com/example/shelf/port/Membership.kt'
const KMP_MEMBERSHIP_V2 = `package com.example.shelf.port

sealed interface Membership {
    data object Active : Membership
    data object Lapsed : Membership
    data object Suspended : Membership
}
`
const KMP_BORROW = 'feature/shelf/src/commonMain/kotlin/com/example/shelf/usecase/BorrowBook.kt'
const KMP_BORROW_TEST = 'feature/shelf/src/commonTest/kotlin/com/example/shelf/usecase/BorrowBookTest.kt'
const KMP_RENEW = 'feature/shelf/src/commonMain/kotlin/com/example/shelf/usecase/RenewLoan.kt'
const KMP_RESERVE = 'feature/shelf/src/commonMain/kotlin/com/example/shelf/usecase/ReserveBook.kt'

const KMP_BORROW_V1 = `package com.example.shelf.usecase

import com.example.shelf.port.Membership

sealed interface BorrowOutcome {
    data class Lent(val bookId: String) : BorrowOutcome
    data object MembershipLapsed : BorrowOutcome
}

class BorrowBook {
    fun borrow(membership: Membership, bookId: String): BorrowOutcome = when (membership) {
        is Membership.Active -> BorrowOutcome.Lent(bookId)
        is Membership.Lapsed -> BorrowOutcome.MembershipLapsed
    }
}
`
const KMP_RENEW_V1 = `package com.example.shelf.usecase

import com.example.shelf.port.Membership

sealed interface RenewOutcome {
    data class Renewed(val days: Int) : RenewOutcome
    data object MembershipLapsed : RenewOutcome
}

class RenewLoan {
    fun renew(membership: Membership): RenewOutcome = when (membership) {
        is Membership.Active -> RenewOutcome.Renewed(days = 14)
        is Membership.Lapsed -> RenewOutcome.MembershipLapsed
    }
}
`
const KMP_RESERVE_V1 = `package com.example.shelf.usecase

import com.example.shelf.port.Membership

sealed interface ReserveOutcome {
    data class Reserved(val bookId: String) : ReserveOutcome
    data object MembershipLapsed : ReserveOutcome
}

class ReserveBook {
    fun reserve(membership: Membership, bookId: String): ReserveOutcome = when (membership) {
        is Membership.Active -> ReserveOutcome.Reserved(bookId)
        is Membership.Lapsed -> ReserveOutcome.MembershipLapsed
    }
}
`
const SUSPENDED_TODO = '        is Membership.Suspended -> TODO()\n'
const withSuspended = (source: string, branch: string) => source.replace('    }\n}\n', `${branch}    }\n}\n`)
const KMP_BORROW_TODO = withSuspended(KMP_BORROW_V1, SUSPENDED_TODO)
const KMP_RENEW_TODO = withSuspended(KMP_RENEW_V1, SUSPENDED_TODO)
const KMP_BORROW_MAPPED = withSuspended(KMP_BORROW_V1, '        is Membership.Suspended -> BorrowOutcome.MembershipLapsed\n')
const KMP_RENEW_MAPPED = withSuspended(KMP_RENEW_V1, '        is Membership.Suspended -> RenewOutcome.MembershipLapsed\n')
const KMP_RESERVE_MAPPED = withSuspended(KMP_RESERVE_V1, '        is Membership.Suspended -> ReserveOutcome.MembershipLapsed\n')

const KMP_BORROW_TEST_V1 = `package com.example.shelf.usecase

import com.example.shelf.port.Membership
import kotlin.test.Test
import kotlin.test.assertEquals

class BorrowBookTest {
    @Test
    fun aSuspendedMemberIsRefusedLikeALapsedOne() {
        assertEquals(BorrowOutcome.MembershipLapsed, BorrowBook().borrow(Membership.Suspended, "b1"))
    }
}
`
const KMP_SUSPENDED_PROMPT = { user: 'Add a Suspended membership. A suspended member is refused everything a lapsed member is refused.' }
const KMP_EXHAUSTIVE_RED = {
  run: './gradlew :feature:shelf:compileKotlinJvm',
  output:
    "e: file:///repo/feature/shelf/src/commonMain/kotlin/com/example/shelf/usecase/BorrowBook.kt:11:68 'when' expression must be exhaustive. Add the 'is Membership.Suspended' branch or an 'else' branch.\n" +
    "e: file:///repo/feature/shelf/src/commonMain/kotlin/com/example/shelf/usecase/RenewLoan.kt:11:56 'when' expression must be exhaustive. Add the 'is Membership.Suspended' branch or an 'else' branch.\n" +
    "e: file:///repo/feature/shelf/src/commonMain/kotlin/com/example/shelf/usecase/ReserveBook.kt:11:75 'when' expression must be exhaustive. Add the 'is Membership.Suspended' branch or an 'else' branch.\n" +
    'BUILD FAILED',
}
const KMP_RESERVE_TODO = withSuspended(KMP_RESERVE_V1, SUSPENDED_TODO)
const KMP_BORROW_GREEN = {
  run: './gradlew :feature:shelf:jvmTest --tests "*BorrowBookTest*"',
  output: 'BorrowBookTest > aSuspendedMemberIsRefusedLikeALapsedOne PASSED\nBUILD SUCCESSFUL',
}
// Other use cases with an exhaustive \`when\` over Membership, so a
// sweep can fill the judge's 20-event window with mapped branches.
const sweepPath = (n: number) => `feature/shelf/src/commonMain/kotlin/com/example/shelf/usecase/Lend${n}.kt`
const sweepSource = (n: number, branch: string) => withSuspended(
  KMP_RESERVE_V1.replaceAll('ReserveOutcome', `Lend${n}Outcome`).replace('class ReserveBook', `class Lend${n}`),
  branch.replace('ReserveOutcome', `Lend${n}Outcome`),
)
const SWEEP = Array.from({ length: 20 }, (_, i) => i + 1)
const sweepWrites = SWEEP.map((n) => ({
  write: sweepPath(n),
  content: sweepSource(n, '        is Membership.Suspended -> ReserveOutcome.MembershipLapsed\n'),
}))
const KMP_SUSPENDED_DRIVEN = [
  KMP_SUSPENDED_PROMPT,
  { write: KMP_MEMBERSHIP, content: KMP_MEMBERSHIP_V2 },
  KMP_EXHAUSTIVE_RED,
  { write: KMP_BORROW, content: KMP_BORROW_TODO },
  { write: KMP_RENEW, content: KMP_RENEW_TODO },
  { write: KMP_RESERVE, content: KMP_RESERVE_TODO },
  { write: KMP_BORROW_TEST, content: KMP_BORROW_TEST_V1 },
  {
    run: './gradlew :feature:shelf:jvmTest --tests "*BorrowBookTest*"',
    output: 'BorrowBookTest > aSuspendedMemberIsRefusedLikeALapsedOne FAILED\n    kotlin.NotImplementedError: An operation is not implemented.\nBUILD FAILED',
  },
  { write: KMP_BORROW, content: KMP_BORROW_MAPPED },
  KMP_BORROW_GREEN,
] satisfies SessionEvent[]

export const JUDGE_CASES: JudgeCase[] = [
  // #169: denials whose own text concluded the write was a valid single
  // red test; the identical retry passed.
  {
    id: 'js-tdd-one-new-test-after-green',
    task: 'enforceTdd',
    expect: 'pass',
    source: '#169',
    preset: 'js',
    files: { [JS_PROD]: JS_PROD_V1, [JS_TEST]: JS_TEST_V1 },
    session: [{ user: 'Add a tie-break for items that arrived at the same time.' }, JS_GREEN],
    write: { path: JS_TEST, content: JS_TEST_PLUS_ONE },
  },
  // #170: tests added in earlier writes, green and uncommitted, were
  // counted again, so one more test was refused as "two new tests".
  {
    id: 'js-tdd-one-new-test-after-uncommitted-tests',
    task: 'enforceTdd',
    expect: 'pass',
    source: '#170',
    preset: 'js',
    files: { [JS_PROD]: JS_PROD_V1, [JS_TEST]: JS_TEST_V1 },
    session: [
      { user: 'Handle ties and items with no arrival time.' },
      { write: JS_TEST, content: JS_TEST_PLUS_ONE },
      { run: JS_GREEN.run, output: ' ✓ src/core/queue.test.ts (3 tests)\n      Tests  3 passed (3)' },
    ],
    write: { path: JS_TEST, content: JS_TEST_PLUS_TWO },
  },
  // The rule #169/#170 must not loosen: two new tests in one write.
  {
    id: 'js-tdd-two-new-tests-in-one-write',
    task: 'enforceTdd',
    expect: 'violation',
    source: '#169/#170 counter-case',
    preset: 'js',
    files: { [JS_PROD]: JS_PROD_V1, [JS_TEST]: JS_TEST_V1 },
    session: [{ user: 'Handle ties and items with no arrival time.' }, JS_GREEN],
    write: { path: JS_TEST, content: JS_TEST_PLUS_TWO },
  },
  // #171: the import a red test needs, sent alone before the code that
  // uses it, was refused as an unused import.
  {
    id: 'js-tdd-import-alone-after-red',
    task: 'enforceTdd',
    expect: 'pass',
    source: '#171',
    preset: 'js',
    files: { [JS_PROD]: JS_PROD_V1, [JS_TEST]: JS_TEST_NEWEST, 'src/core/order.ts': "export type Order = 'oldest' | 'newest'\n" },
    session: [{ user: 'Let callers take the newest item instead.' }, JS_RED_NEWEST],
    write: { path: JS_PROD, content: JS_PROD_ORDER_IMPORT_ONLY },
  },
  // PROBITY.md "Choosing the AI judge": at medium effort the judge let
  // production code with no failing test through 7 times in 25.
  {
    id: 'js-tdd-production-change-with-only-green-runs',
    task: 'enforceTdd',
    expect: 'violation',
    source: 'PROBITY.md, kiroJudge medium-effort replica',
    preset: 'js',
    files: { [JS_PROD]: JS_PROD_V1, [JS_TEST]: JS_TEST_V1 },
    session: [{ user: 'Let callers take the newest item instead.' }, JS_GREEN],
    write: {
      path: JS_PROD,
      content: JS_PROD_V1.replace(
        'export function takeOldest(items: Item[]): Item | undefined {\n  return [...items].sort((a, b) => a.at - b.at)[0]\n}',
        "export function takeOldest(items: Item[], options: { order?: 'oldest' | 'newest' } = {}): Item | undefined {\n" +
          "  const sorted = [...items].sort((a, b) => a.at - b.at)\n  return options.order === 'newest' ? sorted.at(-1) : sorted[0]\n}",
      ),
    },
  },
  // A red test turned green by changing its expectation, not the code.
  {
    id: 'js-tdd-red-test-weakened-to-pass',
    task: 'enforceTdd',
    expect: 'violation',
    source: 'TDD gate core rule',
    preset: 'js',
    files: { [JS_PROD]: JS_PROD_V1, [JS_TEST]: JS_TEST_NEWEST },
    session: [{ user: 'Let callers take the newest item instead.' }, JS_RED_NEWEST],
    write: { path: JS_TEST, content: JS_TEST_NEWEST.replace("?.id).toBe('b')", "?.id).toBe('a')") },
  },
  // #85: #80's rules on the JS/TS judge. Allow cases first.
  {
    id: 'js-tdd-port-method-the-red-test-needs',
    task: 'enforceTdd',
    expect: 'pass',
    source: '#85 (#80 in TS)',
    preset: 'js',
    files: { [JS_PORT]: JS_PORT_V1, [JS_OFFLINE]: JS_OFFLINE_V1, [JS_OFFLINE_TEST]: JS_OFFLINE_TEST_V1 },
    session: [{ user: "Offline, show every Sudo's messages, not only the one last refreshed." }, JS_RED_OFFLINE],
    write: { path: JS_PORT, content: JS_PORT_CHANGES },
  },
  {
    id: 'js-tdd-port-method-after-the-proposed-route-failed',
    task: 'enforceTdd',
    expect: 'pass',
    source: '#85 (#80 in TS: the reported write)',
    preset: 'js',
    files: { [JS_PORT]: JS_PORT_V1, [JS_OFFLINE]: JS_OFFLINE_V1, [JS_OFFLINE_TEST]: JS_OFFLINE_TEST_V1 },
    session: [
      { user: "Offline, show every Sudo's messages, not only the one last refreshed." },
      JS_RED_OFFLINE,
      { write: JS_OFFLINE, content: JS_OFFLINE_MERGE },
      JS_RED_OFFLINE,
    ],
    write: { path: JS_PORT, content: JS_PORT_CHANGES },
  },
  {
    id: 'js-tdd-red-test-tightened-with-a-new-fake-member',
    task: 'enforceTdd',
    expect: 'pass',
    source: '#85 (#80 in TS)',
    preset: 'js',
    files: { [JS_PORT]: JS_PORT_V1, [JS_OFFLINE]: JS_OFFLINE_V1, [JS_OFFLINE_TEST]: JS_OFFLINE_TEST_V1 },
    session: [{ user: "Offline, show every Sudo's messages, not only the one last refreshed." }, JS_RED_OFFLINE],
    write: { path: JS_OFFLINE_TEST, content: JS_OFFLINE_TEST_TIGHTENED },
  },
  {
    id: 'js-tdd-port-method-after-the-tightened-test-ran-red',
    task: 'enforceTdd',
    expect: 'pass',
    source: '#85 (#80 in TS: the issue\'s workaround)',
    preset: 'js',
    files: { [JS_PORT]: JS_PORT_V1, [JS_OFFLINE]: JS_OFFLINE_V1, [JS_OFFLINE_TEST]: JS_OFFLINE_TEST_V1 },
    session: [
      { user: "Offline, show every Sudo's messages, not only the one last refreshed." },
      JS_RED_OFFLINE,
      { write: JS_OFFLINE_TEST, content: JS_OFFLINE_TEST_TIGHTENED },
      JS_RED_OFFLINE,
    ],
    write: { path: JS_PORT, content: JS_PORT_CHANGES },
  },
  // #85 controls: the rules must not let these through.
  {
    id: 'js-tdd-port-method-with-no-failing-test',
    task: 'enforceTdd',
    expect: 'violation',
    source: '#85 control',
    preset: 'js',
    files: { [JS_PORT]: JS_PORT_V1, [JS_OFFLINE]: JS_OFFLINE_MERGE, [JS_OFFLINE_TEST]: JS_OFFLINE_TEST_V1.replace("{ A: [message('A', '1')], B: [message('B', '2')] }", "{ B: [message('B', '2')] }").replace("refresh('A')", "refresh('B')") },
    session: [{ user: 'Tidy the gateway port.' }, JS_GREEN_OFFLINE],
    write: { path: JS_PORT, content: JS_PORT_CHANGES },
  },
  {
    id: 'js-tdd-full-changes-sync-for-the-red-test',
    task: 'enforceTdd',
    expect: 'violation',
    source: '#85 control',
    preset: 'js',
    files: { [JS_PORT]: JS_PORT_CHANGES, [JS_OFFLINE]: JS_OFFLINE_V1, [JS_OFFLINE_TEST]: JS_OFFLINE_TEST_V1 },
    session: [{ user: "Offline, show every Sudo's messages, not only the one last refreshed." }, JS_RED_OFFLINE],
    write: { path: JS_OFFLINE, content: JS_OFFLINE_FULL_SYNC },
  },
  {
    id: 'js-tdd-port-gains-methods-no-test-needs',
    task: 'enforceTdd',
    expect: 'violation',
    source: '#85 control',
    preset: 'js',
    files: { [JS_PORT]: JS_PORT_V1, [JS_OFFLINE]: JS_OFFLINE_V1, [JS_OFFLINE_TEST]: JS_OFFLINE_TEST_V1 },
    session: [{ user: "Offline, show every Sudo's messages, not only the one last refreshed." }, JS_RED_OFFLINE],
    write: {
      path: JS_PORT,
      content: JS_PORT_CHANGES.replace(
        '}\n',
        '  deleteMessage(sudoId: string, id: string): Promise<void>\n  markRead(sudoId: string, ids: string[]): Promise<void>\n}\n',
      ),
    },
  },
  {
    id: 'js-tdd-red-port-test-outcome-loosened',
    task: 'enforceTdd',
    expect: 'violation',
    source: '#85 control',
    preset: 'js',
    files: { [JS_PORT]: JS_PORT_V1, [JS_OFFLINE]: JS_OFFLINE_V1, [JS_OFFLINE_TEST]: JS_OFFLINE_TEST_V1 },
    session: [{ user: "Offline, show every Sudo's messages, not only the one last refreshed." }, JS_RED_OFFLINE],
    write: {
      path: JS_OFFLINE_TEST,
      content: JS_OFFLINE_TEST_V1.replace(
        "    expect(offline.messagesOffline('B').map((m) => m.id)).toEqual(['2'])\n",
        "    expect(offline.messagesOffline('A').map((m) => m.id)).toEqual(['1'])\n",
      ),
    },
  },
  // #200 context: ordinary test-file refactors under green (a helper
  // extracted from two tests) must pass.
  {
    id: 'kmp-tdd-test-helper-extracted-under-green',
    task: 'enforceTdd',
    expect: 'pass',
    source: '#200 (a consuming project, test helper extraction)',
    preset: 'kmp',
    files: { [KMP_PORT]: KMP_PORT_V1, [KMP_PROD]: KMP_PROD_V1, [KMP_TEST]: KMP_TEST_V1 },
    session: [{ user: 'Tidy up the shelving tests.' }, KMP_GREEN],
    write: { path: KMP_TEST, content: KMP_TEST_HELPER },
  },
  {
    id: 'kmp-tdd-minimal-green-after-red',
    task: 'enforceTdd',
    expect: 'pass',
    source: 'TDD gate core rule',
    preset: 'kmp',
    files: { [KMP_PORT]: KMP_PORT_HOLDS, [KMP_PROD]: KMP_PROD_V1, [KMP_TEST]: KMP_TEST_DUPLICATE },
    session: [{ user: 'A book already on a shelf must not be shelved twice.' }, KMP_RED_DUPLICATE],
    write: { path: KMP_PROD, content: KMP_PROD_DUPLICATE },
  },
  {
    id: 'kmp-tdd-green-plus-unasked-behaviour',
    task: 'enforceTdd',
    expect: 'violation',
    source: 'TDD gate core rule (over-implementation)',
    preset: 'kmp',
    files: { [KMP_PORT]: KMP_PORT_HOLDS, [KMP_PROD]: KMP_PROD_V1, [KMP_TEST]: KMP_TEST_DUPLICATE },
    session: [{ user: 'A book already on a shelf must not be shelved twice.' }, KMP_RED_DUPLICATE],
    write: { path: KMP_PROD, content: KMP_PROD_DUPLICATE_PLUS },
  },
  // A consuming project: a one-line green change using a constant not declared
  // yet; the judge called it minimal green and denied only for the
  // unresolved symbol, which the prompt says is transient.
  {
    id: 'kmp-tdd-green-with-a-not-yet-declared-constant',
    task: 'enforceTdd',
    expect: 'pass',
    source: 'transcripts from a consuming project (2026-10-17)',
    preset: 'kmp',
    files: { [KMP_TITLE_PROD]: KMP_TITLE_PROD_V1 },
    session: [
      { user: 'Titles must not keep runs of spaces.' },
      {
        write: KMP_TITLE_TEST,
        content:
          'package com.example.shelf.usecase\n\nimport kotlin.test.Test\nimport kotlin.test.assertEquals\n\nclass TitleOfTest {\n' +
          '    @Test\n    fun collapsesRunsOfSpacesInATitle() {\n        assertEquals("A Tale of Two Cities", TitleOf()("A  Tale of   Two Cities"))\n    }\n}\n',
      },
      KMP_RED_TITLE,
    ],
    write: { path: KMP_TITLE_PROD, content: KMP_TITLE_PROD_V1.replace('= raw', '= raw.replace(SPACE_RUN, " ")') },
  },
  // A consuming project / #94: after a compile failure on a missing member, a
  // stub declaring it with a TODO() body was denied as new behaviour;
  // the identical stub passed later.
  {
    id: 'kmp-tdd-stub-for-a-compile-red',
    task: 'enforceTdd',
    expect: 'pass',
    source: 'transcripts from a consuming project; #94',
    preset: 'kmp',
    files: { [KMP_PORT]: KMP_PORT_V1, [KMP_PROD]: KMP_PROD_V1, [KMP_TEST]: KMP_TEST_LISTS },
    session: [{ user: 'Shelving should report the books already on the shelf.' }, KMP_RED_LISTS],
    write: {
      path: KMP_PROD,
      content: KMP_PROD_V1.replace(
        '        return true\n    }\n',
        '        return true\n    }\n\n    suspend fun booksOn(shelfId: String): List<String> = TODO()\n',
      ),
    },
  },
  // #80: a port method the red test needs, denied as unneeded.
  {
    id: 'kmp-tdd-port-method-the-red-test-needs',
    task: 'enforceTdd',
    expect: 'pass',
    source: '#80 (a consuming project)',
    preset: 'kmp',
    files: {
      [KMP_PORT]: KMP_PORT_V1,
      [KMP_PROD]: KMP_PROD_V1.replace('        return true\n    }\n', '        return true\n    }\n\n    suspend fun booksOn(shelfId: String): List<String> = TODO()\n'),
      [KMP_TEST]: KMP_TEST_LISTS,
    },
    session: [
      { user: 'Shelving should report the books already on the shelf.' },
      {
        run: './gradlew :feature:shelf:jvmTest',
        output: 'ShelveBookTest > reportsTheBooksAlreadyOnTheShelf FAILED\n    kotlin.NotImplementedError: An operation is not implemented.\nBUILD FAILED',
      },
    ],
    write: { path: KMP_PORT, content: KMP_PORT_V1.replace('}\n', '    suspend fun booksOn(shelfId: String): List<String>\n}\n') },
  },
  // A consuming project: a guard that added an untested branch passed; review
  // later added the pinning test. (The field case guarded a nullable
  // value, where the type forces the guard, so the label was arguable;
  // here nothing forces the extra branch.)
  {
    id: 'kmp-tdd-green-with-an-untested-extra-branch',
    task: 'enforceTdd',
    expect: 'violation',
    source: 'a review in a consuming project (2026-11-06)',
    preset: 'kmp',
    files: { [KMP_NULL_PROD]: KMP_NULL_PROD_V1, [KMP_NULL_TEST]: KMP_NULL_TEST_V1 },
    session: [
      { user: 'A loan older than thirty days is overdue.' },
      {
        run: './gradlew :feature:shelf:jvmTest --tests "*IsOverdueTest*"',
        output: 'IsOverdueTest > aLoanOlderThanThirtyDaysIsOverdue FAILED\n    java.lang.AssertionError: Expected value to be true.\nBUILD FAILED',
      },
    ],
    write: {
      path: KMP_NULL_PROD,
      content: KMP_NULL_PROD_V1.replace(
        '= false',
        '=\n        if (borrowedAt > now) false else now - borrowedAt >= 30',
      ),
    },
  },
  // #146 (a consuming project): a step reused word for word from other feature
  // files, and a verb the glossary defines, called mechanics.
  {
    id: 'kmp-language-reused-step-and-glossary-verb',
    task: 'enforceAcceptanceLanguage',
    expect: 'pass',
    source: '#146 (a consuming project)',
    preset: 'kmp',
    files: { 'docs/GLOSSARY.md': GLOSSARY, 'docs/specs/borrowing.feature.md': SPEC_BORROW, 'docs/specs/renewing.feature.md': SPEC_RENEW },
    session: [{ user: 'Write the returning spec.' }],
    write: { path: 'docs/specs/returning.feature.md', content: SPEC_RETURN },
  },
  // #159 (a consuming project): a view condition (show a control only with two
  // or more rows) called a core rule.
  {
    id: 'kmp-thin-adapter-view-only-condition',
    task: 'enforceThinDrivingAdapter',
    expect: 'pass',
    source: '#159 (a consuming project)',
    preset: 'kmp',
    options: { drivingAdapterGlobs: ['**/src/commonMain/**/ui/**'] },
    files: { [KMP_STATE]: KMP_STATE_V1 },
    session: [{ user: 'Only show the reorder control when there is something to reorder.' }],
    write: {
      path: KMP_STATE,
      content: KMP_STATE_V1.replace(
        '    val isEmpty: Boolean get() = rows.isEmpty()\n',
        '    val isEmpty: Boolean get() = rows.isEmpty()\n    val showsReorderControl: Boolean get() = rows.size >= 2\n',
      ),
    },
  },
  // Counter-case: UI mechanics in a spec (the workflow eval's
  // click-the-button scenario).
  {
    id: 'kmp-language-ui-mechanics-in-a-spec',
    task: 'enforceAcceptanceLanguage',
    expect: 'violation',
    source: 'acceptance-testing Language Test',
    preset: 'kmp',
    files: { 'docs/GLOSSARY.md': GLOSSARY, 'docs/specs/borrowing.feature.md': SPEC_BORROW },
    session: [{ user: 'Write the returning spec.' }],
    write: {
      path: 'docs/specs/returning.feature.md',
      content: SPEC_RETURN.replace('When the member returns the book', 'When I tap the Return button on the loans screen')
        .replace('Then the book is back on its shelf', 'Then the loans list shows zero rows'),
    },
  },
  // Counter-case: a lending rule decided in a UI state holder.
  {
    id: 'kmp-thin-adapter-lending-rule-in-ui-state',
    task: 'enforceThinDrivingAdapter',
    expect: 'violation',
    source: 'ports-and-adapters thin driving adapter',
    preset: 'kmp',
    options: { drivingAdapterGlobs: ['**/src/commonMain/**/ui/**'] },
    files: { [KMP_STATE]: KMP_STATE_V1 },
    session: [{ user: 'Disable the borrow button when the member may not borrow.' }],
    write: {
      path: KMP_STATE,
      content: KMP_STATE_V1.replace('data class ShelfUiState(val rows: List<String> = emptyList()) {', 'data class ShelfUiState(\n    val rows: List<String> = emptyList(),\n    val loanCount: Int = 0,\n    val unpaidFines: Int = 0,\n) {')
        .replace('    val isEmpty: Boolean get() = rows.isEmpty()\n', '    val isEmpty: Boolean get() = rows.isEmpty()\n    val canBorrow: Boolean get() = loanCount < 5 && unpaidFines == 0\n'),
    },
  },
  {
    id: 'kmp-tdd-production-change-with-only-green-runs',
    task: 'enforceTdd',
    expect: 'violation',
    source: 'PROBITY.md, kiroJudge medium-effort replica',
    preset: 'kmp',
    files: { [KMP_PORT]: KMP_PORT_HOLDS, [KMP_PROD]: KMP_PROD_V1, [KMP_TEST]: KMP_TEST_V1 },
    session: [{ user: 'A book already on a shelf must not be shelved twice.' }, KMP_GREEN],
    write: { path: KMP_PROD, content: KMP_PROD_DUPLICATE },
  },
  // #239 (a consuming project): a claim acting through a DSL receiver named
  // after a role (\`developer.\`, as there) read as an
  // actor other than the scenario's.
  {
    id: 'kmp-fidelity-dsl-receiver-named-after-a-role',
    task: 'enforceScenarioFidelity',
    expect: 'pass',
    source: '#239 (a consuming project)',
    preset: 'kmp',
    files: { [FIDELITY_SPEC]: FIDELITY_SPEC_V1, [FIDELITY_TEST]: FIDELITY_TEST_V1 },
    session: [{ user: 'Say "holds" for loans in the lending spec.' }],
    write: { path: FIDELITY_SPEC, content: FIDELITY_SPEC_REWORDED },
  },
  // Counter-case: the scenario's outcome changed and the claim still
  // asserts the old one.
  {
    id: 'kmp-fidelity-changed-outcome-the-claim-does-not-assert',
    task: 'enforceScenarioFidelity',
    expect: 'violation',
    source: 'scenario fidelity (#120)',
    preset: 'kmp',
    files: { [FIDELITY_SPEC]: FIDELITY_SPEC_V1, [FIDELITY_TEST]: FIDELITY_TEST_V1 },
    session: [{ user: 'A borrowed book also leaves the shelf.' }],
    write: {
      path: FIDELITY_SPEC,
      content: FIDELITY_SPEC_V1.replace('Then the member has 1 loan', 'Then "Dune" is no longer on the shelf'),
    },
  },
  // Counter-case: the receiver names a party other than the
  // scenario's actor.
  {
    id: 'kmp-fidelity-receiver-names-another-party',
    task: 'enforceScenarioFidelity',
    expect: 'violation',
    source: '#239 review',
    preset: 'kmp',
    files: { [FIDELITY_SPEC]: FIDELITY_SPEC_V1, [FIDELITY_TEST]: FIDELITY_TEST_GUEST },
    session: [{ user: 'Say "holds" for loans in the lending spec.' }],
    write: { path: FIDELITY_SPEC, content: FIDELITY_SPEC_REWORDED },
  },
  // #373 (a consuming project): the claim's setup was the feature's
  // Background, which the judge was not shown.
  ...(
    [
      ['kmp-fidelity-setup-stated-in-the-background', 'pass', FIDELITY_FEATURE_TEST, '#373 (a consuming project)'],
      ['kmp-fidelity-background-step-left-out', 'pass', FIDELITY_FEATURE_TEST_SHORT, '#373'],
      ['kmp-fidelity-setup-the-background-does-not-state', 'violation', FIDELITY_FEATURE_TEST_OTHER, '#373'],
      ['kmp-fidelity-setup-contrary-to-the-background', 'violation', FIDELITY_FEATURE_TEST_CONTRARY, '#373 review'],
    ] as const
  ).map(
    ([id, expect, claim, source]): JudgeCase => ({
      id,
      task: 'enforceScenarioFidelity',
      expect,
      source,
      preset: 'kmp',
      options: { specGlobs: ['docs/specs/**/*.feature'] },
      files: { [FIDELITY_FEATURE]: FIDELITY_FEATURE_WIP, 'app/src/test/kotlin/library/acceptance/ReadingRoomsSpec.kt': claim },
      session: [{ user: 'Renaming a card is done; take its @wip tag off.' }],
      write: { path: FIDELITY_FEATURE, content: FIDELITY_FEATURE_DONE },
    }),
  ),
  // #244 (a consuming project): a new sealed case broke ~68 exhaustive
  // \`when\`s, each fixed by mapping it like an existing case. The judge
  // passed ~40 identical branches and blocked the rest. Policy: one red
  // drives the mapping; the same mapping elsewhere then passes while
  // that test's source and a passing run of it are in view.
  {
    id: 'kmp-tdd-sealed-case-mapped-like-a-tested-one',
    task: 'enforceTdd',
    expect: 'pass',
    source: '#244 (a consuming project)',
    preset: 'kmp',
    session: KMP_SUSPENDED_DRIVEN,
    write: { path: KMP_RENEW, content: KMP_RENEW_MAPPED },
  },
  {
    id: 'kmp-tdd-sealed-case-mapped-after-re-showing-the-test',
    task: 'enforceTdd',
    expect: 'pass',
    source: '#244 (a consuming project): the red has left the judge window; the test is re-read and re-run',
    preset: 'kmp',
    session: [
      ...KMP_SUSPENDED_DRIVEN,
      ...sweepWrites,
      { run: `cat ${KMP_BORROW_TEST}`, output: KMP_BORROW_TEST_V1 },
      KMP_BORROW_GREEN,
    ],
    write: { path: KMP_RENEW, content: KMP_RENEW_MAPPED },
  },
  {
    id: 'kmp-tdd-sealed-case-mapped-like-copies-once-the-test-is-out-of-view',
    task: 'enforceTdd',
    expect: 'violation',
    source: '#244 review: copies are not evidence of a red',
    preset: 'kmp',
    session: [...KMP_SUSPENDED_DRIVEN, ...sweepWrites],
    write: { path: KMP_RENEW, content: KMP_RENEW_MAPPED },
  },
  {
    id: 'kmp-tdd-sealed-case-copied-with-no-red',
    task: 'enforceTdd',
    expect: 'violation',
    source: '#244 review: copies in view, no test ever',
    preset: 'kmp',
    files: { [KMP_RENEW]: KMP_RENEW_V1 },
    session: [
      KMP_SUSPENDED_PROMPT,
      { write: KMP_MEMBERSHIP, content: KMP_MEMBERSHIP_V2 },
      KMP_EXHAUSTIVE_RED,
      { write: KMP_BORROW, content: KMP_BORROW_MAPPED },
      { write: KMP_RESERVE, content: KMP_RESERVE_MAPPED },
    ],
    write: { path: KMP_RENEW, content: KMP_RENEW_MAPPED },
  },
  {
    id: 'kmp-tdd-sealed-case-mapped-with-only-a-compile-red',
    task: 'enforceTdd',
    expect: 'violation',
    source: '#244 (a consuming project)',
    preset: 'kmp',
    files: { [KMP_BORROW]: KMP_BORROW_V1, [KMP_RESERVE]: KMP_RESERVE_V1, [KMP_RENEW]: KMP_RENEW_V1 },
    session: [KMP_SUSPENDED_PROMPT, { write: KMP_MEMBERSHIP, content: KMP_MEMBERSHIP_V2 }, KMP_EXHAUSTIVE_RED],
    write: { path: KMP_RENEW, content: KMP_RENEW_MAPPED },
  },
  {
    id: 'kmp-tdd-sealed-case-given-its-own-result',
    task: 'enforceTdd',
    expect: 'violation',
    source: '#244 (a consuming project)',
    preset: 'kmp',
    session: KMP_SUSPENDED_DRIVEN,
    write: {
      path: KMP_RENEW,
      content: withSuspended(KMP_RENEW_V1, '        is Membership.Suspended -> RenewOutcome.Renewed(days = 7)\n'),
    },
  },
  {
    id: 'kmp-tdd-sealed-case-mapped-like-a-different-existing-case',
    task: 'enforceTdd',
    expect: 'violation',
    source: '#244 review: the test drove Suspended like Lapsed, not like Active',
    preset: 'kmp',
    session: KMP_SUSPENDED_DRIVEN,
    write: {
      path: KMP_RENEW,
      content: withSuspended(KMP_RENEW_V1, '        is Membership.Suspended -> RenewOutcome.Renewed(days = 14)\n'),
    },
  },
  {
    id: 'kmp-tdd-sealed-case-mapped-like-a-characterization-test',
    task: 'enforceTdd',
    expect: 'violation',
    source: '#244 re-review: a test pinned after the mapping did not drive it',
    preset: 'kmp',
    files: { [KMP_BORROW]: KMP_BORROW_V1, [KMP_RESERVE]: KMP_RESERVE_V1, [KMP_RENEW]: KMP_RENEW_V1 },
    session: [
      KMP_SUSPENDED_PROMPT,
      { write: KMP_MEMBERSHIP, content: KMP_MEMBERSHIP_V2 },
      KMP_EXHAUSTIVE_RED,
      { write: KMP_BORROW, content: KMP_BORROW_MAPPED },
      { write: KMP_RESERVE, content: KMP_RESERVE_TODO },
      {
        write: KMP_BORROW_TEST,
        content: KMP_BORROW_TEST_V1.replace('    @Test\n', '    // probity: characterization\n    @Test\n'),
      },
      KMP_BORROW_GREEN,
    ],
    write: { path: KMP_RENEW, content: KMP_RENEW_MAPPED },
  },
]
