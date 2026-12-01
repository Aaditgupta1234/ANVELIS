import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../src/lib/prisma.js';
import {
  memberBorrowBook,
  borrowBook,
  returnBook,
  memberReturnBook,
  renewLoan,
  getMyActiveLoans,
  getLoanHistory,
} from '../src/services/loan.service.js';
import {
  searchLoans,
  getOverdueReport,
  getMemberReport,
} from '../src/modules/reporting/reporting.service.js';
import { getBorrowingAnalytics } from '../src/services/analytics.service.js';
import {
  borrowBookValidator,
  queryLoansValidator,
} from '../src/validations/loan.validation.js';
import { config } from '../src/config/env.js';
import { UserRole, CopyStatus, LoanStatus, ReservationStatus, CopyCondition } from '@prisma/client';

/**
 * In-memory transactional Prisma test double simulating:
 * - Parameterized `SELECT id FROM "User" WHERE id = $1 FOR UPDATE` row locks
 * - Loan creation, updateMany, findUnique, findMany with `book` and `bookCopy` relations
 * - Full transaction rollback when an error is thrown inside `prisma.$transaction`
 */
function createTransactionalPrismaHarness(initialState) {
  let state = structuredClone(initialState);
  let idCounter = 1;
  const userLocks = new Map();
  const rowLocks = new Map();
  const rawQueries = [];

  const nextId = (prefix) => `${prefix}-${idCounter++}`;

  const acquireKeyedLock = async (lockMap, key, txContext) => {
    const lockTag = `${lockMap === userLocks ? 'user' : 'row'}:${key}`;
    if (txContext?.heldLockKeys?.has(lockTag)) {
      return null;
    }
    const prev = lockMap.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    lockMap.set(key, prev.then(() => current));
    await prev;
    txContext?.heldLockKeys?.add(lockTag);
    return () => {
      release();
      if (lockMap.get(key) === current) {
        lockMap.delete(key);
      }
    };
  };

  const matchOrClause = (row, orList, view) => {
    return orList.some((cond) => matchesWhere(row, cond, view));
  };

  const matchesWhere = (row, where = {}, view) => {
    if (!where) return true;
    return Object.entries(where).every(([key, val]) => {
      if (val === undefined) return true;
      if (key === 'OR') return matchOrClause(row, val, view);
      if (key === 'book') {
        const bk = view.getBooks().find((b) => b.id === row.bookId);
        return bk ? matchesWhere(bk, val, view) : false;
      }
      if (key === 'bookCopy') {
        if (!row.copyId) return false;
        const copy = view.getCopies().find((c) => c.id === row.copyId);
        return copy ? matchesWhere(copy, val, view) : false;
      }
      if (key === 'user') {
        const usr = view.getUsers().find((u) => u.id === row.userId);
        return usr ? matchesWhere(usr, val, view) : false;
      }
      if (val === null) return row[key] == null;
      if (val && typeof val === 'object' && !Array.isArray(val) && !(val instanceof Date)) {
        if ('in' in val) return val.in.includes(row[key]);
        if ('not' in val) return row[key] !== val.not;
        if ('gt' in val) return row[key] != null && new Date(row[key]) > new Date(val.gt);
        if ('lt' in val) return row[key] != null && new Date(row[key]) < new Date(val.lt);
        if ('lte' in val) return row[key] != null && new Date(row[key]) <= new Date(val.lte);
        if ('gte' in val) return row[key] != null && new Date(row[key]) >= new Date(val.gte);
        if ('contains' in val) {
          if (typeof row[key] !== 'string') return false;
          const needle = val.mode === 'insensitive' ? val.contains.toLowerCase() : val.contains;
          const haystack = val.mode === 'insensitive' ? row[key].toLowerCase() : row[key];
          return haystack.includes(needle);
        }
      }
      return row[key] === val;
    });
  };

  const makeView = (txContext) => ({
    getUsers: () => state.users,
    getBooks: () => state.books,
    getCopies: () => {
      if (!txContext) return state.bookCopies;
      const base = state.bookCopies.map((c) => txContext.updatedCopies.get(c.id) || c);
      return [...base, ...txContext.createdCopies];
    },
    getLoans: () => {
      if (!txContext) return state.loans;
      const base = state.loans.map((l) => txContext.updatedLoans.get(l.id) || l);
      return [...base, ...txContext.createdLoans];
    },
    getReservations: () => {
      if (!txContext) return state.reservations;
      const base = state.reservations.map((r) => txContext.updatedReservations.get(r.id) || r);
      return [...base, ...txContext.createdReservations];
    },
  });

  const hydrateLoan = (row, select, view) => {
    const out = structuredClone(row);
    const bk = view.getBooks().find((b) => b.id === row.bookId) || null;
    const copy = row.copyId ? view.getCopies().find((c) => c.id === row.copyId) || null : null;
    const usr = view.getUsers().find((u) => u.id === row.userId) || null;

    if (!select) {
      return out;
    }

    const projected = {};
    for (const [k, v] of Object.entries(select)) {
      if (!v) continue;
      if (k === 'book') {
        projected.book = bk
          ? { ...structuredClone(bk), authors: bk.authors || [], categories: bk.categories || [] }
          : null;
      } else if (k === 'bookCopy') {
        projected.bookCopy = copy
          ? {
              ...structuredClone(copy),
              book: bk
                ? { ...structuredClone(bk), authors: bk.authors || [], categories: bk.categories || [] }
                : null,
            }
          : null;
      } else if (k === 'user') {
        projected.user = usr ? structuredClone(usr) : null;
      } else {
        projected[k] = out[k];
      }
    }
    return projected;
  };

  const buildClient = (txContext = null) => {
    const view = makeView(txContext);

    return {
      $queryRaw: async (strings, ...values) => {
        const sqlText = Array.isArray(strings) ? strings.join('$?') : String(strings);
        rawQueries.push({ sqlText, values });
        if (sqlText.includes('FROM "User"') && sqlText.includes('FOR UPDATE')) {
          const userId = values[0];
          if (txContext) {
            const release = await acquireKeyedLock(userLocks, userId, txContext);
            if (release) txContext.releases.push(release);
          }
          return view.getUsers().filter((u) => u.id === userId).map((u) => ({ id: u.id }));
        }
        if (sqlText.includes('FROM "Loan"') && sqlText.includes('FOR UPDATE')) {
          const loanId = values[0];
          if (txContext) {
            const release = await acquireKeyedLock(rowLocks, `loan:${loanId}`, txContext);
            if (release) txContext.releases.push(release);
          }
          return view.getLoans().filter((l) => l.id === loanId).map((l) => ({ id: l.id }));
        }
        return [];
      },
      user: {
        findUnique: async ({ where, select }) => {
          await Promise.resolve();
          const found = view.getUsers().find((u) => u.id === where.id || (where.email && u.email === where.email));
          if (!found) return null;
          if (!select) return structuredClone(found);
          const out = {};
          for (const k of Object.keys(select)) if (select[k]) out[k] = found[k];
          return out;
        },
      },
      book: {
        findUnique: async ({ where, select }) => {
          await Promise.resolve();
          const found = view.getBooks().find((b) => b.id === where.id);
          if (!found) return null;
          if (!select) return structuredClone(found);
          const out = {};
          for (const k of Object.keys(select)) if (select[k]) out[k] = found[k];
          return out;
        },
      },
      bookCopy: {
        findUnique: async ({ where, include, select }) => {
          await Promise.resolve();
          const found = view.getCopies().find((c) => c.id === where.id);
          if (!found) return null;
          const copyObj = structuredClone(found);
          if (include?.book) {
            const b = view.getBooks().find((bk) => bk.id === found.bookId);
            copyObj.book = b ? structuredClone(b) : null;
          }
          if (select) {
            const out = {};
            for (const k of Object.keys(select)) if (select[k]) out[k] = copyObj[k];
            return out;
          }
          return copyObj;
        },
      },
      loan: {
        count: async ({ where }) => {
          await Promise.resolve();
          return view.getLoans().filter((l) => matchesWhere(l, where, view)).length;
        },
        findUnique: async ({ where, select }) => {
          await Promise.resolve();
          const found = view.getLoans().find((l) => l.id === where.id);
          if (!found) return null;
          return hydrateLoan(found, select, view);
        },
        findFirst: async ({ where, select }) => {
          await Promise.resolve();
          const found = view.getLoans().find((l) => matchesWhere(l, where, view));
          return found ? hydrateLoan(found, select, view) : null;
        },
        findMany: async ({ where, select, orderBy, skip = 0, take }) => {
          await Promise.resolve();
          let list = view.getLoans().filter((l) => matchesWhere(l, where, view));
          if (orderBy?.issueDate === 'desc') {
            list = list.sort((a, b) => new Date(b.issueDate) - new Date(a.issueDate));
          } else if (orderBy?.dueDate) {
            const dir = orderBy.dueDate === 'desc' ? -1 : 1;
            list = list.sort((a, b) => dir * (new Date(a.dueDate) - new Date(b.dueDate)));
          }
          if (typeof skip === 'number' && typeof take === 'number') {
            list = list.slice(skip, skip + take);
          }
          return list.map((l) => hydrateLoan(l, select, view));
        },
        create: async ({ data, select }) => {
          await Promise.resolve();
          if (txContext?.injectLoanCreateError) {
            throw new Error('Injected database failure during loan creation');
          }
          const record = {
            id: nextId('loan'),
            copyId: null,
            renewCount: 0,
            returnDate: null,
            fineAmount: 0,
            createdAt: new Date(),
            ...data,
          };
          if (txContext) txContext.createdLoans.push(record);
          else state.loans.push(record);
          return hydrateLoan(record, select, view);
        },
        update: async ({ where, data, select }) => {
          await Promise.resolve();
          const target = view.getLoans().find((l) => l.id === where.id);
          if (!target) throw new Error('Loan not found');
          const updated = { ...target, ...data };
          if (txContext) txContext.updatedLoans.set(where.id, updated);
          else Object.assign(target, data);
          return hydrateLoan(updated, select, view);
        },
        updateMany: async ({ where, data }) => {
          await Promise.resolve();
          if (txContext && where?.id) {
            const release = await acquireKeyedLock(rowLocks, `loan:${where.id}`, txContext);
            if (release) txContext.releases.push(release);
          }
          const matches = view.getLoans().filter((l) => matchesWhere(l, where, view));
          for (const row of matches) {
            const nextData = { ...row };
            for (const [k, v] of Object.entries(data)) {
              if (v && typeof v === 'object' && 'increment' in v) {
                nextData[k] = (nextData[k] || 0) + v.increment;
              } else {
                nextData[k] = v;
              }
            }
            if (txContext) {
              txContext.updatedLoans.set(row.id, nextData);
            } else {
              Object.assign(row, nextData);
            }
          }
          return { count: matches.length };
        },
        groupBy: async ({ by, where }) => {
          await Promise.resolve();
          const filtered = view.getLoans().filter((l) => matchesWhere(l, where, view));
          const groups = new Map();
          for (const row of filtered) {
            const key = by.map((f) => row[f]).join('::');
            if (!groups.has(key)) {
              const entry = { _count: { id: 0 }, _sum: { fineAmount: 0 } };
              for (const f of by) entry[f] = row[f];
              groups.set(key, entry);
            }
            const g = groups.get(key);
            g._count.id += 1;
            g._sum.fineAmount += Number(row.fineAmount || 0);
          }
          return Array.from(groups.values());
        },
      },
      reservation: {
        count: async ({ where }) => {
          await Promise.resolve();
          return view.getReservations().filter((r) => matchesWhere(r, where, view)).length;
        },
        findMany: async ({ where }) => {
          await Promise.resolve();
          return view.getReservations().filter((r) => matchesWhere(r, where, view)).map((r) => structuredClone(r));
        },
      },
      order: {
        count: async () => 0,
        findMany: async () => [],
      },
      review: {
        findMany: async () => [],
        aggregate: async () => ({ _count: { id: 0 }, _avg: { rating: 0 } }),
      },
    };
  };

  const installOnPrisma = (options = {}) => {
    const original = {
      $transaction: prisma.$transaction,
      $queryRaw: prisma.$queryRaw,
      user: prisma.user,
      book: prisma.book,
      bookCopy: prisma.bookCopy,
      loan: prisma.loan,
      reservation: prisma.reservation,
      order: prisma.order,
      review: prisma.review,
    };

    const rootClient = buildClient(null);
    Object.assign(prisma, rootClient);

    prisma.$transaction = async (callback) => {
      const txContext = {
        releases: [],
        heldLockKeys: new Set(),
        updatedCopies: new Map(),
        createdCopies: [],
        updatedLoans: new Map(),
        createdLoans: [],
        updatedReservations: new Map(),
        createdReservations: [],
        injectLoanCreateError: Boolean(options.injectLoanCreateError),
      };
      const txClient = buildClient(txContext);

      try {
        const result = await callback(txClient);
        for (const [id, updated] of txContext.updatedCopies.entries()) {
          const target = state.bookCopies.find((c) => c.id === id);
          if (target) Object.assign(target, updated);
        }
        state.bookCopies.push(...txContext.createdCopies);
        for (const [id, updated] of txContext.updatedLoans.entries()) {
          const target = state.loans.find((l) => l.id === id);
          if (target) Object.assign(target, updated);
        }
        state.loans.push(...txContext.createdLoans);
        for (const [id, updated] of txContext.updatedReservations.entries()) {
          const target = state.reservations.find((r) => r.id === id);
          if (target) Object.assign(target, updated);
        }
        state.reservations.push(...txContext.createdReservations);
        return result;
      } finally {
        for (const release of txContext.releases) release();
      }
    };

    return {
      getState: () => state,
      getRawQueries: () => rawQueries,
      restore: () => Object.assign(prisma, original),
    };
  };

  return { installOnPrisma };
}

function createBaseFixture() {
  const users = [
    { id: 'member-1', username: 'alice', email: 'alice@example.com', role: UserRole.MEMBER, isActive: true },
    { id: 'member-2', username: 'bob', email: 'bob@example.com', role: UserRole.MEMBER, isActive: true },
    { id: 'member-3', username: 'carol', email: 'carol@example.com', role: UserRole.MEMBER, isActive: true },
    { id: 'admin-1', username: 'admin', email: 'admin@example.com', role: UserRole.ADMIN, isActive: true },
  ];

  const books = Array.from({ length: 7 }, (_, i) => ({
    id: `book-${i + 1}`,
    title: `Book Title ${i + 1}`,
    isbn: `978000000000${i + 1}`,
    coverImage: null,
    pdfUrl: `https://example.com/books/${i + 1}.pdf`,
    stockQuantity: i === 0 ? 0 : 4, // book-1 has 0 physical shop stock
    isDeleted: false,
    isBorrowable: true,
    authors: [{ author: { id: `author-${i + 1}`, fullName: `Author ${i + 1}` } }],
    categories: [{ category: { id: `cat-${(i % 2) + 1}`, name: i % 2 === 0 ? 'Fiction' : 'History' } }],
  }));

  // Notice: book-6 has ZERO BookCopy rows at all; book-1 has only BORROWED / RESERVED physical copies
  const bookCopies = [
    {
      id: 'copy-1',
      bookId: 'book-1',
      barcode: 'BC-1',
      status: CopyStatus.BORROWED,
      condition: CopyCondition.NEW,
    },
    {
      id: 'copy-2',
      bookId: 'book-2',
      barcode: 'BC-2',
      status: CopyStatus.RESERVED,
      condition: CopyCondition.GOOD,
    },
    {
      id: 'copy-3',
      bookId: 'book-3',
      barcode: 'BC-3',
      status: CopyStatus.LOST,
      condition: CopyCondition.FAIR,
    },
    {
      id: 'copy-4',
      bookId: 'book-4',
      barcode: 'BC-4',
      status: CopyStatus.MAINTENANCE,
      condition: CopyCondition.GOOD,
    },
    {
      id: 'copy-5',
      bookId: 'book-5',
      barcode: 'BC-5',
      status: CopyStatus.AVAILABLE,
      condition: CopyCondition.NEW,
    },
    {
      id: 'copy-7',
      bookId: 'book-7',
      barcode: 'BC-7',
      status: CopyStatus.AVAILABLE,
      condition: CopyCondition.NEW,
    },
  ];

  return { users, books, bookCopies, loans: [], reservations: [] };
}

test('Multiple members can borrow the same book title simultaneously with zero stock and no reservations', async () => {
  const harness = createTransactionalPrismaHarness(createBaseFixture()).installOnPrisma();
  try {
    // Borrow via bookCopyId referencing copy-1 (status BORROWED, book-1 stockQuantity = 0)
    const [r1, r2, r3] = await Promise.all([
      memberBorrowBook({ userId: 'member-1', bookCopyId: 'copy-1' }),
      memberBorrowBook({ userId: 'member-2', bookCopyId: 'copy-1' }),
      memberBorrowBook({ userId: 'member-3', bookId: 'book-1' }),
    ]);

    assert.equal(r1.bookId, 'book-1');
    assert.equal(r2.bookId, 'book-1');
    assert.equal(r3.bookId, 'book-1');
    assert.equal(r3.copyId, null);
    // Compatibility normalization for frontend mapper when copyId is null
    assert.equal(r3.bookCopy.bookId, 'book-1');
    assert.equal(r3.bookCopy.book.title, 'Book Title 1');

    const state = harness.getState();
    assert.equal(state.loans.length, 3);
    assert.equal(state.books.find((b) => b.id === 'book-1').stockQuantity, 0);
    assert.equal(state.bookCopies.find((c) => c.id === 'copy-1').status, CopyStatus.BORROWED);
  } finally {
    harness.restore();
  }
});

test('Zero physical BookCopy rows & active Reservations do not block borrowing via bookId', async () => {
  const fixture = createBaseFixture();
  fixture.books[5].stockQuantity = 0; // book-6 has 0 stock and 0 BookCopy rows
  fixture.reservations.push({
    id: 'res-other',
    userId: 'member-2',
    bookId: 'book-6',
    copyId: null,
    status: ReservationStatus.PENDING,
    createdAt: new Date(),
  });
  const harness = createTransactionalPrismaHarness(fixture).installOnPrisma();
  try {
    const loan = await memberBorrowBook({ userId: 'member-1', bookId: 'book-6' });
    assert.equal(loan.bookId, 'book-6');
    assert.equal(loan.copyId, null);
    assert.equal(loan.status, LoanStatus.BORROWED);
    assert.equal(harness.getState().books.find((b) => b.id === 'book-6').stockQuantity, 0);
  } finally {
    harness.restore();
  }
});

test('Same member can borrow same book title up to 3 times across history (returned loans count), 4th is rejected', async () => {
  const harness = createTransactionalPrismaHarness(createBaseFixture()).installOnPrisma();
  try {
    // Borrow 1 -> Return
    const l1 = await memberBorrowBook({ userId: 'member-1', bookId: 'book-1' });
    await memberReturnBook({ userId: 'member-1', loanId: l1.id });

    // Borrow 2 -> Return (via copyId as well)
    const l2 = await memberBorrowBook({ userId: 'member-1', bookCopyId: 'copy-1' });
    await returnBook({ loanId: l2.id });

    // Borrow 3 (admin-assisted) -> Return
    const l3 = await borrowBook({ userId: 'member-1', bookId: 'book-1' });
    await memberReturnBook({ userId: 'member-1', loanId: l3.id });

    // 4th attempt by member-1 for book-1 must fail with 403 even with 0 active loans
    await assert.rejects(
      () => memberBorrowBook({ userId: 'member-1', bookId: 'book-1' }),
      (err) => err.statusCode === 403 && /3 times/i.test(err.message)
    );

    await assert.rejects(
      () => borrowBook({ userId: 'member-1', copyId: 'copy-1' }),
      (err) => err.statusCode === 403 && /3 times/i.test(err.message)
    );

    // Independent per member: member-2 can still borrow book-1 3 times
    const m2Loan1 = await memberBorrowBook({ userId: 'member-2', bookId: 'book-1' });
    assert.equal(m2Loan1.userId, 'member-2');

    // Historical loans preserved
    const history = await getLoanHistory({ currentUser: { id: 'member-1' }, page: 1, limit: 10 });
    assert.equal(history.loans.length, 3);
    assert.ok(history.loans.every((l) => l.status === LoanStatus.RETURNED));
  } finally {
    harness.restore();
  }
});

test('Member cannot hold 2 simultaneous active loans or more than MAX_ACTIVE_LOANS = 5', async () => {
  const harness = createTransactionalPrismaHarness(createBaseFixture()).installOnPrisma();
  try {
    // Active loans 1..5 across 5 distinct titles
    for (let i = 1; i <= 5; i += 1) {
      await memberBorrowBook({ userId: 'member-1', bookId: `book-${i}` });
    }

    // 6th distinct title rejected by 5-active-loan cap
    await assert.rejects(
      () => memberBorrowBook({ userId: 'member-1', bookId: 'book-6' }),
      (err) => err.statusCode === 403 && /maximum allowed active loans is 5/i.test(err.message)
    );

    // Admin borrow also enforces MAX_ACTIVE_LOANS = 5
    await assert.rejects(
      () => borrowBook({ userId: 'member-1', bookId: 'book-6' }),
      (err) => err.statusCode === 403 && /maximum allowed active loans is 5/i.test(err.message)
    );

    // Returning book-1 frees a slot so book-6 succeeds
    const active = await getMyActiveLoans({ currentUser: { id: 'member-1' } });
    assert.equal(active.length, 5);
    await memberReturnBook({ userId: 'member-1', loanId: active[0].id });

    const sixth = await memberBorrowBook({ userId: 'member-1', bookId: 'book-6' });
    assert.equal(sixth.bookId, 'book-6');
  } finally {
    harness.restore();
  }
});

test('Same member cannot hold two simultaneous active loans for the same book title', async () => {
  const harness = createTransactionalPrismaHarness(createBaseFixture()).installOnPrisma();
  try {
    await memberBorrowBook({ userId: 'member-1', bookId: 'book-1' });

    await assert.rejects(
      () => memberBorrowBook({ userId: 'member-1', bookCopyId: 'copy-1' }),
      (err) => err.statusCode === 409 && /already have an active loan/i.test(err.message)
    );
  } finally {
    harness.restore();
  }
});

test('Concurrent requests for same member serialize on User FOR UPDATE lock and cannot bypass 5-loan limit', async () => {
  const harness = createTransactionalPrismaHarness(createBaseFixture()).installOnPrisma();
  try {
    const attempts = [1, 2, 3, 4, 5, 6, 7].map((i) =>
      memberBorrowBook({ userId: 'member-1', bookId: `book-${i}` })
    );

    const results = await Promise.allSettled(attempts);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    assert.equal(fulfilled.length, 5);
    assert.equal(rejected.length, 2);
    assert.ok(rejected.every((r) => r.reason.statusCode === 403));

    const userLockQueries = harness
      .getRawQueries()
      .filter((q) => q.sqlText.includes('FROM "User"') && q.sqlText.includes('FOR UPDATE'));
    assert.equal(userLockQueries.length, 7);
    assert.ok(userLockQueries.every((q) => q.values[0] === 'member-1'));
  } finally {
    harness.restore();
  }
});

test('Concurrent requests with historical loans serialize and cannot bypass 3-lifetime-borrow limit', async () => {
  const fixture = createBaseFixture();
  fixture.loans.push(
    {
      id: 'hist-1',
      userId: 'member-1',
      bookId: 'book-1',
      copyId: 'copy-1',
      status: LoanStatus.RETURNED,
      issueDate: new Date('2026-01-01T00:00:00.000Z'),
      dueDate: new Date('2026-01-15T00:00:00.000Z'),
      returnDate: new Date('2026-01-10T00:00:00.000Z'),
    },
    {
      id: 'hist-2',
      userId: 'member-1',
      bookId: 'book-1',
      copyId: 'copy-1',
      status: LoanStatus.RETURNED,
      issueDate: new Date('2026-02-01T00:00:00.000Z'),
      dueDate: new Date('2026-02-15T00:00:00.000Z'),
      returnDate: new Date('2026-02-10T00:00:00.000Z'),
    }
  );
  const harness = createTransactionalPrismaHarness(fixture).installOnPrisma();
  try {
    const results = await Promise.allSettled([
      memberBorrowBook({ userId: 'member-1', bookId: 'book-1' }),
      borrowBook({ userId: 'member-1', copyId: 'copy-1' }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok([403, 409].includes(rejected[0].reason.statusCode));
    assert.equal(
      harness.getState().loans.filter((l) => l.userId === 'member-1' && l.bookId === 'book-1').length,
      3
    );
  } finally {
    harness.restore();
  }
});

test('Borrowing and returning never modify Book.stockQuantity or BookCopy.status', async () => {
  const harness = createTransactionalPrismaHarness(createBaseFixture()).installOnPrisma();
  try {
    const stateBefore = structuredClone(harness.getState());
    const loan = await borrowBook({ userId: 'member-1', copyId: 'copy-5' });
    await returnBook({ loanId: loan.id });

    const stateAfter = harness.getState();
    assert.deepEqual(
      stateAfter.books.map((b) => ({ id: b.id, stockQuantity: b.stockQuantity })),
      stateBefore.books.map((b) => ({ id: b.id, stockQuantity: b.stockQuantity }))
    );
    assert.deepEqual(
      stateAfter.bookCopies.map((c) => ({ id: c.id, status: c.status })),
      stateBefore.bookCopies.map((c) => ({ id: c.id, status: c.status }))
    );
  } finally {
    harness.restore();
  }
});

test('Admin borrowBook enforces non-member and soft-deleted book checks cleanly', async () => {
  const fixture = createBaseFixture();
  fixture.books[0].isDeleted = true;
  const harness = createTransactionalPrismaHarness(fixture).installOnPrisma();
  try {
    await assert.rejects(
      () => borrowBook({ userId: 'admin-1', bookId: 'book-2' }),
      (err) => err.statusCode === 400 && /Only members can borrow books/i.test(err.message)
    );

    await assert.rejects(
      () => borrowBook({ userId: 'member-1', bookId: 'book-1' }),
      (err) => err.statusCode === 400 && /soft deleted/i.test(err.message)
    );
  } finally {
    harness.restore();
  }
});

function createMockExpressRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function runMiddleware(middleware, req) {
  const res = createMockExpressRes();
  let nextCalled = false;
  middleware(req, res, () => {
    nextCalled = true;
  });
  return { nextCalled, res };
}

test('Overdue reporting works cleanly with both copyId = null and legacy loans across all sorts', async () => {
  const now = Date.now();
  const fixture = createBaseFixture();
  fixture.loans.push(
    {
      id: 'overdue-null-copy',
      userId: 'member-1',
      bookId: 'book-6',
      copyId: null,
      status: LoanStatus.OVERDUE,
      issueDate: new Date(now - 20 * 86400000),
      dueDate: new Date(now - 5 * 86400000),
      returnDate: null,
      fineAmount: 0,
      renewCount: 0,
    },
    {
      id: 'overdue-legacy-copy',
      userId: 'member-2',
      bookId: 'book-5',
      copyId: 'copy-5',
      status: LoanStatus.BORROWED,
      issueDate: new Date(now - 25 * 86400000),
      dueDate: new Date(now - 10 * 86400000),
      returnDate: null,
      fineAmount: 0,
      renewCount: 0,
    }
  );

  const harness = createTransactionalPrismaHarness(fixture).installOnPrisma();
  try {
    // 1. In-memory daysOverdue sorting
    const byDays = await getOverdueReport({ sortBy: 'daysOverdue', sortOrder: 'desc', page: 1, limit: 10 });
    assert.equal(byDays.items.length, 2);
    assert.equal(byDays.items[0].loanId, 'overdue-legacy-copy');
    assert.equal(byDays.items[0].book.title, 'Book Title 5');
    assert.equal(byDays.items[0].copy.barcode, 'BC-5');
    assert.equal(byDays.items[1].loanId, 'overdue-null-copy');
    assert.equal(byDays.items[1].book.title, 'Book Title 6');
    assert.equal(byDays.items[1].book.isbn, '9780000000006');
    assert.equal(byDays.items[1].copy.barcode, null);

    // 2. Database dueDate sorting and filtering by bookId on copyId = null loan
    const byBook = await getOverdueReport({ bookId: 'book-6', sortBy: 'dueDate', sortOrder: 'asc', page: 1, limit: 10 });
    assert.equal(byBook.items.length, 1);
    assert.equal(byBook.items[0].loanId, 'overdue-null-copy');
    assert.equal(byBook.items[0].book.title, 'Book Title 6');
    assert.equal(byBook.items[0].copy.barcode, null);
  } finally {
    harness.restore();
  }
});

test('Reporting searchLoans & getMemberReport include both legacy and copyId = null loans', async () => {
  const fixture = createBaseFixture();
  fixture.loans.push(
    {
      id: 'loan-legacy',
      userId: 'member-1',
      bookId: 'book-5',
      copyId: 'copy-5',
      status: LoanStatus.BORROWED,
      issueDate: new Date('2026-03-01T00:00:00.000Z'),
      dueDate: new Date('2026-03-15T00:00:00.000Z'),
      returnDate: null,
      fineAmount: 0,
      renewCount: 0,
      createdAt: new Date('2026-03-01T00:00:00.000Z'),
    },
    {
      id: 'loan-catalogue',
      userId: 'member-1',
      bookId: 'book-6',
      copyId: null,
      status: LoanStatus.RETURNED,
      issueDate: new Date('2026-03-02T00:00:00.000Z'),
      dueDate: new Date('2026-03-16T00:00:00.000Z'),
      returnDate: new Date('2026-03-10T00:00:00.000Z'),
      fineAmount: 0,
      renewCount: 0,
      createdAt: new Date('2026-03-02T00:00:00.000Z'),
    }
  );

  const harness = createTransactionalPrismaHarness(fixture).installOnPrisma();
  try {
    const allSearch = await searchLoans({ page: 1, limit: 10 });
    assert.equal(allSearch.items.length, 2);

    const byNullCopyBook = await searchLoans({ bookId: 'book-6', page: 1, limit: 10 });
    assert.equal(byNullCopyBook.items.length, 1);
    assert.equal(byNullCopyBook.items[0].id, 'loan-catalogue');
    assert.equal(byNullCopyBook.items[0].book.title, 'Book Title 6');
    assert.equal(byNullCopyBook.items[0].bookCopy.book.title, 'Book Title 6');

    const byTitleSearch = await searchLoans({ search: 'Book Title 6', page: 1, limit: 10 });
    assert.equal(byTitleSearch.items.length, 1);
    assert.equal(byTitleSearch.items[0].id, 'loan-catalogue');

    const byLegacyBook = await searchLoans({ bookId: 'book-5', page: 1, limit: 10 });
    assert.equal(byLegacyBook.items.length, 1);
    assert.equal(byLegacyBook.items[0].id, 'loan-legacy');

    const memberReportAll = await getMemberReport({ memberId: 'member-1', activityType: 'all' });
    assert.equal(memberReportAll.summary.totalLoans, 2);
    assert.equal(memberReportAll.summary.activeLoans, 1);
    assert.equal(memberReportAll.summary.returnedLoans, 1);
    assert.equal(memberReportAll.activity.loans.length, 1);
    assert.equal(memberReportAll.activity.loanHistory.length, 1);
    assert.equal(memberReportAll.activity.loanHistory[0].bookCopy.book.title, 'Book Title 6');

    // Paginated activityType=loans exercises buildMemberStatistics fallback DB queries
    const memberReportPaged = await getMemberReport({ memberId: 'member-1', activityType: 'loans', page: 1, limit: 1 });
    assert.equal(memberReportPaged.summary.totalLoans, 2);
    assert.equal(memberReportPaged.summary.returnedLoans, 1);
  } finally {
    harness.restore();
  }
});

test('Analytics getBorrowingAnalytics counts copyId = null loans alongside legacy loans', async () => {
  const fixture = createBaseFixture();
  fixture.loans.push(
    {
      id: 'a-loan-1',
      userId: 'member-1',
      bookId: 'book-6',
      copyId: null,
      status: LoanStatus.RETURNED,
      issueDate: new Date('2026-04-01T00:00:00.000Z'),
      dueDate: new Date('2026-04-15T00:00:00.000Z'),
      returnDate: new Date('2026-04-05T00:00:00.000Z'),
      createdAt: new Date('2026-04-01T00:00:00.000Z'),
    },
    {
      id: 'a-loan-2',
      userId: 'member-2',
      bookId: 'book-6',
      copyId: null,
      status: LoanStatus.RETURNED,
      issueDate: new Date('2026-04-02T00:00:00.000Z'),
      dueDate: new Date('2026-04-16T00:00:00.000Z'),
      returnDate: new Date('2026-04-06T00:00:00.000Z'),
      createdAt: new Date('2026-04-02T00:00:00.000Z'),
    },
    {
      id: 'a-loan-3',
      userId: 'member-3',
      bookId: 'book-5',
      copyId: 'copy-5',
      status: LoanStatus.RETURNED,
      issueDate: new Date('2026-04-03T00:00:00.000Z'),
      dueDate: new Date('2026-04-17T00:00:00.000Z'),
      returnDate: new Date('2026-04-07T00:00:00.000Z'),
      createdAt: new Date('2026-04-03T00:00:00.000Z'),
    }
  );

  const harness = createTransactionalPrismaHarness(fixture).installOnPrisma();
  try {
    const analytics = await getBorrowingAnalytics({ limit: 10 });
    const book6Entry = analytics.mostBorrowedBooks.find((b) => b.bookId === 'book-6');
    const book5Entry = analytics.mostBorrowedBooks.find((b) => b.bookId === 'book-5');

    assert.equal(book6Entry?.borrowCount, 2);
    assert.equal(book5Entry?.borrowCount, 1);

    const historyCategory = analytics.topCategories.find((c) => c.categoryName === 'History');
    const fictionCategory = analytics.topCategories.find((c) => c.categoryName === 'Fiction');
    assert.equal(historyCategory?.borrowCount, 2);
    assert.equal(fictionCategory?.borrowCount, 1);
  } finally {
    harness.restore();
  }
});

test('Mismatched bookId and copyId are rejected with HTTP 400 and create no loan', async () => {
  const harness = createTransactionalPrismaHarness(createBaseFixture()).installOnPrisma();
  try {
    // copy-1 belongs to book-1, NOT book-2
    await assert.rejects(
      () => memberBorrowBook({ userId: 'member-1', bookId: 'book-2', bookCopyId: 'copy-1' }),
      (err) => err.statusCode === 400 && /does not belong/i.test(err.message)
    );

    await assert.rejects(
      () => borrowBook({ userId: 'member-1', bookId: 'book-2', copyId: 'copy-1' }),
      (err) => err.statusCode === 400 && /does not belong/i.test(err.message)
    );

    assert.equal(harness.getState().loans.length, 0);

    // Matching bookId and copyId succeeds normally
    const matchedLoan = await memberBorrowBook({ userId: 'member-1', bookId: 'book-1', bookCopyId: 'copy-1' });
    assert.equal(matchedLoan.bookId, 'book-1');
    assert.equal(matchedLoan.copyId, 'copy-1');
  } finally {
    harness.restore();
  }
});

test('Two simultaneous memberReturnBook requests cannot both succeed or overwrite returnDate', async () => {
  const harness = createTransactionalPrismaHarness(createBaseFixture()).installOnPrisma();
  try {
    const stateBefore = structuredClone(harness.getState());
    const loan = await memberBorrowBook({ userId: 'member-1', bookCopyId: 'copy-5' });

    const results = await Promise.allSettled([
      memberReturnBook({ userId: 'member-1', loanId: loan.id }),
      memberReturnBook({ userId: 'member-1', loanId: loan.id }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.statusCode, 409);

    const savedLoan = harness.getState().loans.find((l) => l.id === loan.id);
    assert.equal(savedLoan.status, LoanStatus.RETURNED);
    assert.equal(new Date(savedLoan.returnDate).getTime(), new Date(fulfilled[0].value.returnDate).getTime());

    // Stock and BookCopy status unaffected
    assert.equal(
      harness.getState().books.find((b) => b.id === 'book-5').stockQuantity,
      stateBefore.books.find((b) => b.id === 'book-5').stockQuantity
    );
    assert.equal(
      harness.getState().bookCopies.find((c) => c.id === 'copy-5').status,
      stateBefore.bookCopies.find((c) => c.id === 'copy-5').status
    );
  } finally {
    harness.restore();
  }
});

test('Concurrent renewLoan requests cannot exceed renewalLimit and support copyId = null loans', async () => {
  const harness = createTransactionalPrismaHarness(createBaseFixture()).installOnPrisma();
  try {
    const loan = await memberBorrowBook({ userId: 'member-1', bookId: 'book-6' });
    assert.equal(loan.copyId, null);

    // Fire 4 simultaneous renewal requests against a configured renewalLimit of 2
    const attempts = Array.from({ length: config.renewalLimit + 2 }, () =>
      renewLoan({ loanId: loan.id, currentUser: { id: 'member-1' } })
    );
    const results = await Promise.allSettled(attempts);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    assert.equal(fulfilled.length, config.renewalLimit);
    assert.equal(rejected.length, 2);
    assert.ok(rejected.every((r) => [400, 409].includes(r.reason.statusCode)));

    const updatedLoan = harness.getState().loans.find((l) => l.id === loan.id);
    assert.equal(updatedLoan.renewCount, config.renewalLimit);
  } finally {
    harness.restore();
  }
});

test('borrowBookValidator accepts nullable bookCopyId with valid bookId and queryLoansValidator rejects invalid bookId', () => {
  const validBookId = '11111111-1111-4111-8111-111111111111';

  // 1. { bookCopyId: null, bookId: validUuid } passes
  const req1 = { body: { bookCopyId: null, bookId: validBookId } };
  const r1 = runMiddleware(borrowBookValidator, req1);
  assert.equal(r1.nextCalled, true);
  assert.equal(req1.body.bookId, validBookId);

  // 2. { bookCopyId: null } without bookId is still rejected
  const r2 = runMiddleware(borrowBookValidator, { body: { bookCopyId: null } });
  assert.equal(r2.nextCalled, false);
  assert.equal(r2.res.statusCode, 400);

  // 3. { bookCopyId: null, bookId: 'not-a-uuid' } is rejected
  const r3 = runMiddleware(borrowBookValidator, { body: { bookCopyId: null, bookId: 'not-a-uuid' } });
  assert.equal(r3.nextCalled, false);
  assert.equal(r3.res.statusCode, 400);

  // 4. queryLoansValidator rejects invalid bookId and accepts valid bookId
  const invalidQuery = runMiddleware(queryLoansValidator, { query: { bookId: 'bad-id' } });
  assert.equal(invalidQuery.nextCalled, false);
  assert.equal(invalidQuery.res.statusCode, 400);
  assert.ok(invalidQuery.res.body.errors.some((e) => e.field === 'bookId'));

  const validQueryReq = { query: { bookId: ` ${validBookId} ` } };
  const validQuery = runMiddleware(queryLoansValidator, validQueryReq);
  assert.equal(validQuery.nextCalled, true);
  assert.equal(validQueryReq.query.bookId, validBookId);
});

