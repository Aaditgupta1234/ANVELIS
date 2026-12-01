/**
 * @fileoverview Loan module service.
 *
 * Implements business logic for book loans, including borrowing, returning, renewing,
 * and checking active or past loans.
 *
 * @module services/loan
 */

import { prisma } from '../lib/prisma.js';

import { ApiError, buildPaginationMetadata, canAccessResource, isOwner } from '../utils/index.js';
import { UserRole, LoanStatus, ReservationStatus } from '@prisma/client';
import { LOAN_SELECT } from '../shared/selects/loan.select.js';
import { getUserOrThrow } from '../helpers/resource.helper.js';

import { config } from '../config/env.js';
import { logger } from '../config/logger.js';

const DEFAULT_BORROW_DAYS = config.loanDurationDays;

/** Module-level constant: hoisted to avoid per-call primitive allocation in checkBorrowEligibility. */
const MAX_ACTIVE_LOANS = 5;

/** Maximum lifetime borrows (including RETURNED loans) of a given book title per member. */
const MAX_LIFETIME_BOOK_BORROWS = 3;

/**
 * Ensure returned loan payloads retain `loan.bookCopy.book` compatibility for existing frontend mappers
 * even when `copyId` is null (catalogue borrowing with zero physical copies).
 *
 * @param {Object|null} loan - Raw Prisma loan record
 * @returns {Object|null} Normalized loan record
 */
const normalizeLoanResponse = (loan) => {
  if (!loan) return loan;
  if (!loan.bookCopy && loan.book) {
    return {
      ...loan,
      bookCopy: {
        id: loan.copyId || null,
        bookId: loan.bookId,
        book: loan.book
      }
    };
  }
  return loan;
};

const normalizeLoansResponse = (loans) => (Array.isArray(loans) ? loans.map(normalizeLoanResponse) : []);

/**
 * Acquire a PostgreSQL row-level lock on the member's User row inside an active transaction.
 * Serializes concurrent borrow attempts for the same user under READ COMMITTED isolation
 * so active-loan and lifetime per-title limits cannot be bypassed.
 *
 * @param {import('@prisma/client').Prisma.TransactionClient} tx - Active Prisma transaction client
 * @param {string} userId - Member UUID
 */
const lockUserForBorrow = async (tx, userId) => {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
};

/**
 * Compute loan issue and due dates using the configured borrowing window.
 *
 * @returns {{ issueDate: Date, dueDate: Date }}
 */
const buildLoanDates = () => {
  const issueDate = new Date();
  const dueDate = new Date(issueDate);
  dueDate.setDate(issueDate.getDate() + DEFAULT_BORROW_DAYS);
  return { issueDate, dueDate };
};

/**
 * Enforce the maximum active loans limit inside the active transaction.
 *
 * @param {import('@prisma/client').Prisma.TransactionClient} tx - Active Prisma transaction client
 * @param {string} userId - Member UUID
 * @throws {ApiError} 403 if the user already has MAX_ACTIVE_LOANS active loans
 */
const assertActiveLoanLimit = async (tx, userId) => {
  const activeLoansCount = await tx.loan.count({
    where: {
      userId,
      status: {
        in: [LoanStatus.BORROWED, LoanStatus.OVERDUE]
      }
    }
  });

  if (activeLoansCount >= MAX_ACTIVE_LOANS) {
    throw new ApiError(403, `Borrowing limit reached. Maximum allowed active loans is ${MAX_ACTIVE_LOANS}.`);
  }
};

/**
 * Ensure a member does not hold two simultaneous active loans for the same book title.
 *
 * @param {import('@prisma/client').Prisma.TransactionClient} tx - Active Prisma transaction client
 * @param {string} userId - Member UUID
 * @param {string} bookId - Catalogue Book UUID
 * @throws {ApiError} 409 if the member already has an active loan for this book
 */
const assertNoDuplicateActiveBookLoan = async (tx, userId, bookId) => {
  const existingActiveLoan = await tx.loan.findFirst({
    where: {
      userId,
      bookId,
      status: {
        in: [LoanStatus.BORROWED, LoanStatus.OVERDUE]
      }
    },
    select: { id: true }
  });

  if (existingActiveLoan) {
    throw new ApiError(409, 'You already have an active loan for this book.');
  }
};

/**
 * Enforce the lifetime per-title borrowing limit (max 3 across all statuses including RETURNED).
 *
 * @param {import('@prisma/client').Prisma.TransactionClient} tx - Active Prisma transaction client
 * @param {string} userId - Member UUID
 * @param {string} bookId - Catalogue Book UUID
 * @throws {ApiError} 403 if the member has already borrowed this title MAX_LIFETIME_BOOK_BORROWS times
 */
const assertBookLifetimeBorrowLimit = async (tx, userId, bookId) => {
  const lifetimeBorrowCount = await tx.loan.count({
    where: {
      userId,
      bookId
    }
  });

  if (lifetimeBorrowCount >= MAX_LIFETIME_BOOK_BORROWS) {
    throw new ApiError(
      403,
      `Borrowing limit reached for this title. A member can borrow the same book at most ${MAX_LIFETIME_BOOK_BORROWS} times.`
    );
  }
};

/**
 * Resolve a borrowable catalogue book from either `bookId` or a legacy `bookCopyId`/`copyId`.
 * Completely ignores physical BookCopy status and Book.stockQuantity, and never creates BookCopy records.
 *
 * @param {import('@prisma/client').Prisma.TransactionClient} tx - Active Prisma transaction client
 * @param {Object} params
 * @param {string} [params.bookId] - Direct catalogue Book UUID
 * @param {string} [params.copyId] - Legacy BookCopy UUID used by existing clients
 * @param {number} [params.deletedStatus=404] - Status code when book is soft-deleted
 * @param {string} [params.deletedMessage='Book not found.'] - Error message when book is soft-deleted
 * @returns {Promise<{ bookId: string, copyId: string|null }>}
 */
const resolveBorrowableBook = async (
  tx,
  { bookId, copyId, deletedStatus = 404, deletedMessage = 'Book not found.' }
) => {
  let targetBookId = bookId || null;
  let resolvedCopyId = null;

  if (copyId) {
    const copy = await tx.bookCopy.findUnique({
      where: { id: copyId },
      select: { id: true, bookId: true }
    });
    if (!copy) {
      throw new ApiError(404, 'Book copy not found.');
    }
    if (targetBookId && copy.bookId !== targetBookId) {
      throw new ApiError(400, 'Book copy does not belong to the specified book.');
    }
    resolvedCopyId = copy.id;
    targetBookId = targetBookId || copy.bookId;
  }

  const book = await tx.book.findUnique({
    where: { id: targetBookId },
    select: {
      id: true,
      isDeleted: true,
      isBorrowable: true
    }
  });

  if (!book) {
    throw new ApiError(404, 'Book not found.');
  }
  if (book.isDeleted) {
    throw new ApiError(deletedStatus, deletedMessage);
  }
  if (!book.isBorrowable) {
    throw new ApiError(400, 'Book is not borrowable.');
  }

  return { bookId: book.id, copyId: resolvedCopyId };
};

/**
 * Service to borrow a catalogue book (admin-issued).
 * Decoupled from physical BookCopy status and Book.stockQuantity.
 *
 * @param {Object} borrowData - Input data containing userId and copyId or bookId
 * @returns {Promise<Object>} The created loan record
 * @throws {ApiError} 404 if user, copy, or book not found
 * @throws {ApiError} 403 if user is inactive or reached active/lifetime borrowing limits
 * @throws {ApiError} 400 if user role not MEMBER or book soft deleted/non-borrowable
 */
export const borrowBook = async ({ userId, copyId, bookId }) => {
  if (!userId) {
    throw new ApiError(400, 'userId is required.');
  }
  if (!copyId && !bookId) {
    throw new ApiError(400, 'copyId or bookId is required.');
  }

  return await prisma.$transaction(async (tx) => {
    // 1. Lock user row to serialize concurrent borrow requests for this member
    await lockUserForBorrow(tx, userId);

    // 2. Verify user exists, is an active MEMBER, and has fewer than MAX_ACTIVE_LOANS active loans
    const user = await getUserOrThrow(userId, tx, { id: true, role: true, isActive: true });
    if (user.role !== UserRole.MEMBER) {
      throw new ApiError(400, 'Only members can borrow books.');
    }
    if (!user.isActive) {
      throw new ApiError(403, 'Member account is inactive.');
    }
    await assertActiveLoanLimit(tx, userId);

    // 3. Resolve catalogue book without checking physical stock or BookCopy availability
    const resolved = await resolveBorrowableBook(tx, {
      bookId,
      copyId,
      deletedStatus: 400,
      deletedMessage: 'Book is soft deleted and cannot be borrowed.'
    });

    // 4. Prevent duplicate simultaneous active loans & enforce lifetime max 3 borrows per (user, book)
    await assertNoDuplicateActiveBookLoan(tx, userId, resolved.bookId);
    await assertBookLifetimeBorrowLimit(tx, userId, resolved.bookId);

    // 5. Create Loan (never modifies BookCopy or Book.stockQuantity)
    const { issueDate, dueDate } = buildLoanDates();
    const loan = await tx.loan.create({
      data: {
        userId,
        bookId: resolved.bookId,
        copyId: resolved.copyId,
        issueDate,
        dueDate,
        status: LoanStatus.BORROWED
      },
      select: LOAN_SELECT
    });

    return normalizeLoanResponse(loan);
  }, { maxWait: 5000, timeout: 10000 });
};

/**
 * Service to return a borrowed book copy.
 *
 * @param {Object} returnData - Input data containing loanId
 * @returns {Promise<Object>} The updated loan record
 * @throws {ApiError} 404 if loan or associated copy not found
 * @throws {ApiError} 400 if loan is already returned
 */
export const returnBook = async ({ loanId }) => {
  // 1. Verify loan exists
  const loan = await prisma.loan.findUnique({
    where: { id: loanId }
  });
  if (!loan) {
    throw new ApiError(404, 'Loan not found.');
  }

  // 2. Verify loan is not already returned
  if (loan.status === LoanStatus.RETURNED) {
    throw new ApiError(400, 'Loan already returned.');
  }

  const returnDate = new Date();

  return await prisma.$transaction(async (tx) => {
    // 3. Update Loan status to RETURNED only if it is not already RETURNED (OCC check)
    // Historical Loan record is preserved for lifetime borrow counting; physical BookCopy/stock is untouched.
    const updateResult = await tx.loan.updateMany({
      where: {
        id: loanId,
        status: { not: LoanStatus.RETURNED }
      },
      data: {
        status: LoanStatus.RETURNED,
        returnDate
      }
    });

    if (updateResult.count === 0) {
      throw new ApiError(400, 'Loan already returned.');
    }

    // 4. Fetch the updated loan using LOAN_SELECT
    const updatedLoan = await tx.loan.findUnique({
      where: { id: loanId },
      select: LOAN_SELECT
    });

    return normalizeLoanResponse(updatedLoan);
  }, { maxWait: 5000, timeout: 10000 });
};

/**
 * Service to retrieve a single loan by its ID.
 *
 * @param {Object} queryData - Input data containing loanId and currentUser
 * @returns {Promise<Object>} The loan record
 * @throws {ApiError} 404 if loan not found
 * @throws {ApiError} 403 if member attempts to retrieve another user's loan
 */
export const getLoanById = async ({ loanId, currentUser }) => {
  const loan = await prisma.loan.findUnique({
    where: { id: loanId },
    select: LOAN_SELECT
  });

  if (!loan) {
    throw new ApiError(404, 'Loan not found.');
  }

  // Enforce access control: Admin can retrieve any loan, Member only their own.
  if (!canAccessResource(currentUser, loan.userId)) {
    throw new ApiError(403, 'You do not have permission to perform this action.');
  }

  return normalizeLoanResponse(loan);
};

/**
 * Service to retrieve a paginated collection of loans.
 *
 * @param {Object} query - Validated query parameters
 * @returns {Promise<Object>} Object containing the list of loans and pagination metadata
 */
export const getLoans = async ({ page, limit, sortBy, sortOrder, status, userId, copyId, bookId }) => {
  const where = {
    book: {
      isDeleted: false
    }
  };

  if (status) {
    where.status = status;
  }
  if (userId) {
    where.userId = userId;
  }
  if (copyId) {
    where.copyId = copyId;
  }
  if (bookId) {
    where.bookId = bookId;
  }

  const skip = (page - 1) * limit;

  const [loans, total] = await Promise.all([
    prisma.loan.findMany({
      where,
      skip,
      take: limit,
      orderBy: {
        [sortBy]: sortOrder
      },
      select: LOAN_SELECT
    }),
    prisma.loan.count({ where })
  ]);

  return {
    loans: normalizeLoansResponse(loans),
    pagination: buildPaginationMetadata(total, page, limit, 'legacy')
  };
};

/**
 * Service to return a borrowed book copy (delegate of returnBook for Phase 9.7).
 *
 * @param {Object} data - Input data containing loanId
 * @returns {Promise<Object>} The updated loan record
 */
export const returnLoan = returnBook;

/**
 * Service to synchronize overdue loan statuses for Phase 9.8.
 * Detects active loans whose due date has passed and transitions them to OVERDUE.
 *
 * @returns {Promise<{updatedCount: number, checkedAt: Date}>} Summary of updates
 */
export const syncOverdueLoans = async () => {
  try {
    const now = new Date();

    const result = await prisma.loan.updateMany({
      where: {
        status: LoanStatus.BORROWED,
        dueDate: {
          lt: now
        }
      },
      data: {
        status: LoanStatus.OVERDUE
      }
    });

    logger.info('[LOAN] Overdue loans synchronized successfully', {
      action: 'sync_overdue_loans',
      updatedCount: result.count,
      checkedAt: now.toISOString()
    });

    return {
      updatedCount: result.count,
      checkedAt: now
    };
  } catch (error) {
    logger.error(
      '[LOAN] Unexpected error during overdue loans synchronization',
      {
        action: 'sync_overdue_loans_error',
        reason: error.message
      },
      error.stack
    );
    throw error;
  }
};

/**
 * Retrieves the authenticated member's active loans.
 *
 * This orchestrator coordinates the active loan retrieval workflow and
 * delegates data fetching to the private `fetchActiveLoans` helper.
 *
 * @param {Object} params - Input parameters
 * @param {Object} params.currentUser - The authenticated user context object
 * @returns {Promise<Array>} List of active loans
 */
export const getMyActiveLoans = async ({ currentUser }) => {
  return fetchActiveLoans({ currentUser });
};

/**
 * Private helper to fetch active loans from the database.
 *
 * This helper retrieves the raw list of active loans (BORROWED or OVERDUE)
 * for the authenticated user using Prisma, ordered chronologically by creation date.
 *
 * @param {Object} params - Input parameters
 * @param {Object} params.currentUser - The authenticated user context object
 * @returns {Promise<Array>} List of raw active loan records
 * @throws {Error} Propagates any database/connection errors after logging
 */
const fetchActiveLoans = async ({ currentUser }) => {
  try {
    const loans = await prisma.loan.findMany({
      where: {
        userId: currentUser.id,
        status: {
          in: [LoanStatus.BORROWED, LoanStatus.OVERDUE]
        },
        book: {
          isDeleted: false
        }
      },
      select: LOAN_SELECT,
      orderBy: {
        createdAt: 'desc'
      }
    });

    logger.info('[LOAN] Active loans retrieved successfully', {
      action: 'get_active_loans',
      userId: currentUser.id,
      loanCount: loans.length
    });

    return normalizeLoansResponse(loans);
  } catch (error) {
    logger.error(
      'Unexpected error during active loans retrieval',
      {
        action: 'get_active_loans_error',
        userId: currentUser.id,
        reason: error.message
      },
      error.stack
    );
    throw error;
  }
};

/**
 * Retrieves the authenticated member's loan history.
 *
 * This orchestrator applies query parameter defaults, calculates pagination offsets,
 * enforces user ownership context, and delegates database retrieval to the private
 * `retrieveLoanHistory` helper.
 *
 * @param {Object} params - Input parameters
 * @param {Object} params.currentUser - The authenticated user context object
 * @param {number} [params.page] - Optional page number
 * @param {number} [params.limit] - Optional page limit
 * @param {string} [params.status] - Optional filter by status
 * @param {string} [params.sort] - Optional sort direction
 * @returns {Promise<Array>} List of past loans
 */
export const getLoanHistory = async ({ currentUser, page, limit, status, sort }) => {
  const pageVal = page !== undefined && page !== null ? page : 1;
  const limitVal = limit !== undefined && limit !== null ? limit : 10;
  const sortVal = sort !== undefined && sort !== null ? sort : 'desc';

  try {
    const skip = (pageVal - 1) * limitVal;
    const take = limitVal;

    const queryParams = {
      userId: currentUser.id,
      skip,
      take,
      sort: sortVal
    };

    if (status !== undefined && status !== null) {
      queryParams.status = status;
    }

    const history = await retrieveLoanHistory(queryParams);

    logger.info('[LOAN] Loan history retrieved successfully', {
      action: 'loan_history_retrieved',
      userId: currentUser.id,
      page: Number(pageVal),
      limit: Number(limitVal),
      status: status || null,
      sort: sortVal,
      returnedCount: history.loans?.length ?? 0
    });

    return history;
  } catch (error) {
    logger.error(
      '[LOAN] Unexpected error during loan history retrieval',
      {
        action: 'loan_history_retrieved_failed',
        userId: currentUser?.id,
        page: Number(pageVal),
        limit: Number(limitVal),
        status: status || null,
        sort: sortVal,
        reason: error.message
      },
      error.stack
    );
    throw error;
  }
};

/**
 * Private helper to retrieve loan history records from the database.
 *
 * This helper queries all loan history records for the user from Prisma
 * and returns them along with pagination metadata.
 *
 * @param {Object} params - Input parameters
 * @param {string} params.userId - The UUID of the authenticated user
 * @param {number} params.skip - Query offset skip count
 * @param {number} params.take - Query limit take count
 * @param {string} [params.status] - Optional status filter
 * @param {string} params.sort - Sort direction ('asc' or 'desc')
 * @returns {Promise<Object>} Object containing the loans list and pagination metadata
 */
const retrieveLoanHistory = async ({ userId, skip, take, status, sort }) => {
  const where = {
    userId,
    book: {
      isDeleted: false
    }
  };
  if (status !== undefined && status !== null) {
    where.status = status;
  }

  const [loans, total] = await Promise.all([
    prisma.loan.findMany({
      where,
      skip,
      take,
      orderBy: {
        issueDate: sort
      },
      select: LOAN_SELECT
    }),
    prisma.loan.count({ where })
  ]);

  const page = Math.floor(skip / take) + 1;

  return {
    loans: normalizeLoansResponse(loans),
    pagination: buildPaginationMetadata(total, page, take, 'history')
  };
};

/**
 * Service placeholder to renew a borrowed book copy.
 *
 * @param {Object} renewData - Object containing loanId and userId
 * @returns {Promise<Object>} The renewed loan record
 * @throws {ApiError} 501 Not implemented
 */
export const renewLoan = async ({ loanId, currentUser }) => {
  try {
    const renewedLoan = await prisma.$transaction(async (tx) => {
      // Lock the loan row to serialize concurrent renewal requests for the same loan
      await tx.$queryRaw`SELECT id FROM "Loan" WHERE id = ${loanId} FOR UPDATE`;

      const renewalContext = await getRenewalContext({ loanId, currentUser }, tx);
      await validateRenewalEligibility(renewalContext);
      return executeLoanRenewal(renewalContext, tx);
    }, { maxWait: 5000, timeout: 10000 });

    logger.info('[LOAN] Loan renewed successfully', {
      action: 'renew_loan',
      loanId: renewedLoan.id,
      memberId: currentUser.id,
      renewCount: renewedLoan.renewCount,
      newDueDate: renewedLoan.dueDate instanceof Date ? renewedLoan.dueDate.toISOString() : new Date(renewedLoan.dueDate).toISOString()
    });

    return renewedLoan;
  } catch (error) {
    const reason = error.message || 'Unknown error';
    const metadata = {
      action: 'renew_loan_failed',
      loanId,
      memberId: currentUser?.id,
      reason
    };

    if (error instanceof ApiError && error.statusCode < 500) {
      logger.warn(`[LOAN] Loan renewal failed: ${reason}`, metadata);
    } else {
      logger.error(
        `[LOAN] Loan renewal failed: ${reason}`,
        {
          action: 'renew_loan_error',
          loanId,
          memberId: currentUser?.id
        },
        error.stack
      );
    }

    throw error;
  }
};

const getRenewalContext = async ({ loanId, currentUser }, tx = prisma) => {
  const loan = await tx.loan.findUnique({
    where: { id: loanId },
    select: LOAN_SELECT
  });

  if (!loan) {
    throw new ApiError(404, 'Loan not found.');
  }

  const targetBookId = loan.bookId || loan.bookCopy?.bookId;

  const book = await tx.book.findUnique({
    where: { id: targetBookId },
    select: { isDeleted: true }
  });

  const activeReservations = await tx.reservation.findMany({
    where: {
      bookId: targetBookId,
      status: {
        in: [ReservationStatus.PENDING, ReservationStatus.READY_FOR_PICKUP]
      },
      userId: {
        not: currentUser.id
      }
    }
  });

  return {
    loan,
    currentUser,
    book,
    activeReservations,
    bookCopy: loan.bookCopy
  };
};

/**
 * Validate renewal eligibility based on business rules.
 *
 * NOTE: Private/encapsulated helper function.
 *
 * @param {Object} context - The renewal context
 * @returns {Promise<void>} Resolves if eligible, throws ApiError otherwise
 * @throws {ApiError} If ownership, loan status, renewal limit, reservation, or soft-delete checks fail
 */
const validateRenewalEligibility = async (context) => {
  const { loan, currentUser, book, activeReservations } = context;

  // A. Ownership Check
  if (!isOwner(currentUser, loan.userId)) {
    throw new ApiError(403, 'You do not have permission to perform this action.');
  }

  // B. Loan Status Check
  if (loan.status !== LoanStatus.BORROWED && loan.status !== LoanStatus.OVERDUE) {
    throw new ApiError(400, 'Loan is not active.');
  }

  // C. Renewal Limit Check
  if (loan.renewCount >= config.renewalLimit) {
    throw new ApiError(400, 'Maximum renewal limit reached.');
  }

  // D. Reservation Conflict Check
  if (activeReservations.length > 0) {
    throw new ApiError(400, 'Loan cannot be renewed because another member has reserved this book.');
  }

  // E. Soft Delete Check
  if (!book || book.isDeleted === true) {
    throw new ApiError(400, 'Book is soft deleted and cannot be renewed.');
  }
};

const executeLoanRenewal = async (context, tx = prisma) => {
  const { loan, currentUser } = context;

  const newDueDate = new Date(loan.dueDate);
  newDueDate.setDate(newDueDate.getDate() + DEFAULT_BORROW_DAYS);

  const updateResult = await tx.loan.updateMany({
    where: {
      id: loan.id,
      userId: currentUser.id,
      status: {
        in: [LoanStatus.BORROWED, LoanStatus.OVERDUE]
      },
      renewCount: {
        lt: config.renewalLimit
      }
    },
    data: {
      dueDate: newDueDate,
      status: LoanStatus.BORROWED,
      renewCount: {
        increment: 1
      }
    }
  });

  if (updateResult.count === 0) {
    throw new ApiError(409, 'Loan is no longer eligible for renewal.');
  }

  const renewed = await tx.loan.findUnique({
    where: { id: loan.id },
    select: LOAN_SELECT
  });

  return normalizeLoanResponse(renewed);
};

/**
 * Service orchestrator to borrow a catalogue book for a member.
 *
 * Performs pre-transaction request validation and delegates eligibility checks,
 * catalogue borrowability validation, lifetime limit checks, and loan creation
 * to a single transactional workflow decoupled from physical BookCopy inventory.
 *
 * @param {Object} borrowData - Object containing userId and bookCopyId or bookId
 * @param {string} borrowData.userId - The UUID of the member
 * @param {string} [borrowData.bookCopyId] - Legacy BookCopy UUID used by existing clients
 * @param {string} [borrowData.bookId] - Direct catalogue Book UUID
 * @returns {Promise<Object>} The created loan record with selected fields
 */
export const memberBorrowBook = async ({ userId, bookCopyId, bookId }) => {
  try {
    // 1. Basic defensive parameter validation (pre-transaction)
    await validateBorrowRequest({ userId, bookCopyId, bookId });

    // 2. Execute locked eligibility checks, lifetime limit check, and loan creation in one transaction
    const loan = await createLoan({ userId, bookCopyId, bookId });

    // Structured success logging (passing metadata as an object)
    const borrowedAt = loan.issueDate instanceof Date ? loan.issueDate.toISOString() : new Date(loan.issueDate).toISOString();
    const dueDate = loan.dueDate instanceof Date ? loan.dueDate.toISOString() : new Date(loan.dueDate).toISOString();
    logger.info('[LOAN] Member borrow successful', {
      action: 'borrow_book',
      memberId: userId,
      bookId: loan.bookId || bookId || null,
      bookCopyId: loan.copyId || bookCopyId || null,
      loanId: loan.id,
      borrowedAt,
      dueDate
    });

    return loan;
  } catch (error) {
    // Structured failure logging
    const reason = error.message || 'Unknown error';

    if (error.statusCode && error.statusCode < 500) {
      logger.warn(`[LOAN] Member borrow failed: ${reason}`, {
        action: 'borrow_book_failed',
        memberId: userId,
        bookId,
        bookCopyId,
        reason
      });
    } else {
      logger.error(
        `[LOAN] Member borrow failed: ${reason}`,
        {
          action: 'borrow_book_error',
          memberId: userId,
          bookId,
          bookCopyId,
          reason
        },
        error.stack
      );
    }

    throw error;
  }
};

/**
 * Basic defensive parameter validation helper.
 *
 * NOTE: Private/encapsulated helper function.
 *
 * @param {Object} data - Object containing userId and bookCopyId or bookId
 * @throws {ApiError} 400 If required parameters are missing
 */
const validateBorrowRequest = async ({ userId, bookCopyId, bookId }) => {
  if (!userId) {
    throw new ApiError(400, 'userId is required.');
  }
  if (!bookCopyId && !bookId) {
    throw new ApiError(400, 'bookCopyId is required.');
  }
};

/**
 * Check if the member is eligible to borrow books using the provided Prisma client.
 *
 * NOTE: Private helper function.
 *
 * @param {Object} eligibilityData - Object containing userId
 * @param {string} eligibilityData.userId - The UUID of the member
 * @param {import('@prisma/client').Prisma.TransactionClient} [tx=prisma] - Prisma transaction client
 * @returns {Promise<void>} Resolves if eligible, otherwise throws ApiError
 * @throws {ApiError} Thrown if user is not found, user is not a member, user account is inactive, or borrowing limit is reached.
 */
const checkBorrowEligibility = async ({ userId }, tx = prisma) => {
  // 1. Fetch user status and role with a minimal select query
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      role: true,
      isActive: true
    }
  });

  if (!user) {
    throw new ApiError(404, 'User not found.');
  }

  // 2. Verify user has the MEMBER role
  if (user.role !== UserRole.MEMBER) {
    throw new ApiError(403, 'Access denied. Member privileges required.');
  }

  // 3. Verify user account is active
  if (!user.isActive) {
    throw new ApiError(403, 'Member account is inactive.');
  }

  // 4. Enforce active loans limit (max 5 active loans)
  await assertActiveLoanLimit(tx, userId);
};


/**
 * Validate eligibility, resolve catalogue book, enforce limits, and create the loan inside one transaction.
 * Does not depend on physical BookCopy status or Book.stockQuantity, and never mutates shop stock.
 *
 * NOTE: Private helper function.
 *
 * @param {Object} loanData - Object containing userId and bookCopyId or bookId
 * @param {string} loanData.userId - The UUID of the member
 * @param {string} [loanData.bookCopyId] - Legacy BookCopy UUID
 * @param {string} [loanData.bookId] - Direct Book UUID
 * @returns {Promise<Object>} The created loan record with selected fields
 * @throws {ApiError|Error} Triggers automatic transaction rollback on any failure
 */
const createLoan = async ({ userId, bookCopyId, bookId }) => {
  return await prisma.$transaction(async (tx) => {
    // 1. Lock the member's User row to serialize concurrent borrow requests for this user
    await lockUserForBorrow(tx, userId);

    // 2. Check user eligibility and active loan count (< 5) inside the locked transaction
    await checkBorrowEligibility({ userId }, tx);

    // 3. Resolve catalogue book without checking physical stock or BookCopy availability
    const resolved = await resolveBorrowableBook(tx, {
      bookId,
      copyId: bookCopyId,
      deletedStatus: 404,
      deletedMessage: 'Book not found.'
    });

    // 4. Prevent duplicate simultaneous active loans & enforce lifetime max 3 borrows per (user, book)
    await assertNoDuplicateActiveBookLoan(tx, userId, resolved.bookId);
    await assertBookLifetimeBorrowLimit(tx, userId, resolved.bookId);

    // 5. Create Loan (never modifies BookCopy or Book.stockQuantity)
    const { issueDate, dueDate } = buildLoanDates();
    const loan = await tx.loan.create({
      data: {
        userId,
        bookId: resolved.bookId,
        copyId: resolved.copyId,
        issueDate,
        dueDate,
        status: LoanStatus.BORROWED
      },
      select: LOAN_SELECT
    });

    return normalizeLoanResponse(loan);
  }, { maxWait: 5000, timeout: 10000 });
};

/**
 * Service placeholder to return a borrowed book copy for a member.
 *
 * Note: Placeholder for Phase 12.3.3 controller wiring. The implementation
 * will be completed during Phase 12.3.4.
 *
 * @param {Object} returnData - Object containing userId and loanId
 * @param {string} returnData.userId - The UUID of the member
 * @param {string} returnData.loanId - The UUID of the loan
 * @returns {Promise<Object>} The updated loan record
 * @throws {ApiError} 501 Not implemented
 */
/**
 * Validate if a member is eligible to return a specific loan.
 *
 * NOTE: Private helper function.
 *
 * @param {Object} eligibilityData - Object containing userId and loanId
 * @param {string} eligibilityData.userId - The UUID of the member
 * @param {string} eligibilityData.loanId - The UUID of the loan
 * @returns {Promise<Object>} Object containing the validated loan
 * @throws {ApiError} 501 Not implemented
 */
const validateReturnEligibility = async ({ userId, loanId }) => {
  // 1. Retrieve the Loan using established query shape
  const loan = await prisma.loan.findUnique({
    where: { id: loanId },
    select: LOAN_SELECT
  });

  // 2. Validate Loan Exists
  if (!loan) {
    throw new ApiError(404, 'Loan not found.');
  }

  // 3. Validate Ownership
  if (!isOwner({ id: userId }, loan.userId)) {
    throw new ApiError(403, 'You do not have permission to perform this action.');
  }

  // 4. Positive Loan Status Validation
  if (loan.status !== LoanStatus.BORROWED && loan.status !== LoanStatus.OVERDUE) {
    if (loan.status === LoanStatus.RETURNED) {
      throw new ApiError(409, 'Loan already returned.');
    }
    throw new ApiError(400, 'Loan is not in a returnable state.');
  }

  // 5. Return the Validated Loan
  return { loan };
};

/**
 * Perform database updates to complete a loan return inside a transaction.
 *
 * NOTE: Private helper function. Assumes authorization, ownership, and return
 * eligibility validation have already completed.
 * Atomically transitions an active Loan to RETURNED and sets returnDate
 * without modifying physical Book.stockQuantity or BookCopy.status.
 *
 * @param {Object} returnData - Object containing the validated loan
 * @param {Object} returnData.loan - The validated loan record
 * @returns {Promise<Object>} The updated loan record
 */
const completeLoanReturn = async ({ loan }) => {
  return prisma.$transaction(async (tx) => {
    // 1. Conditionally update only if the loan is still active (BORROWED or OVERDUE).
    // Prevents concurrent duplicate returns or returnDate overwrites.
    const updateResult = await tx.loan.updateMany({
      where: {
        id: loan.id,
        userId: loan.userId,
        status: {
          in: [LoanStatus.BORROWED, LoanStatus.OVERDUE]
        }
      },
      data: {
        status: LoanStatus.RETURNED,
        returnDate: new Date()
      }
    });

    if (updateResult.count === 0) {
      throw new ApiError(409, 'Loan already returned.');
    }

    const updatedLoan = await tx.loan.findUnique({
      where: { id: loan.id },
      select: LOAN_SELECT
    });

    return normalizeLoanResponse(updatedLoan);
  }, { maxWait: 5000, timeout: 10000 });
};

/**
 * Service orchestrator to return a borrowed book copy for a member.
 *
 * Sequentially coordinates member return eligibility validation and loan return completion.
 *
 * @param {Object} returnData - Object containing userId and loanId
 * @param {string} returnData.userId - The UUID of the member
 * @param {string} returnData.loanId - The UUID of the loan
 * @returns {Promise<Object>} The updated loan record
 */
export const memberReturnBook = async ({ userId, loanId }) => {
  try {
    // 1. Validate return eligibility (Phase 12.3.5)
    const { loan: validatedLoan } = await validateReturnEligibility({ userId, loanId });

    // 2. Perform the database update transaction (Phase 12.3.6)
    const updatedLoan = await completeLoanReturn({ loan: validatedLoan });

    // Structured success logging
    logger.info('Book returned successfully', {
      action: 'loan_return',
      memberId: userId,
      loanId: updatedLoan.id,
      bookCopyId: validatedLoan.copyId,
      borrowedAt: updatedLoan.issueDate,
      dueDate: updatedLoan.dueDate
    });

    return updatedLoan;
  } catch (error) {
    if (error instanceof ApiError) {
      // Structured client validation/authorization warning logging
      logger.warn('Return eligibility check failed', {
        action: 'loan_return_failed',
        memberId: userId,
        loanId,
        reason: error.message,
        statusCode: error.statusCode
      });
    } else {
      // Structured unexpected system failure logging
      logger.error(
        'Unexpected error during return workflow',
        {
          action: 'loan_return_error',
          memberId: userId,
          loanId
        },
        error.stack
      );
    }
    throw error;
  }
};

/**
 * Retrieve all loans for administrative management with dynamic filtering, pagination, and sorting.
 *
 * @param {Object} query - The validated query parameters
 * @param {string} [query.status] - Filter by loan status
 * @param {string} [query.memberId] - Filter by member user UUID
 * @param {string} [query.bookId] - Filter by book UUID
 * @param {string} [query.startDate] - Filter by start date of loan issue
 * @param {string} [query.endDate] - Filter by end date of loan issue
 * @param {number} [query.page] - Page number (defaults to 1)
 * @param {number} [query.limit] - Page limit (defaults to 10)
 * @param {string} [query.sortBy] - Sorting field (defaults to 'createdAt')
 * @param {string} [query.sortOrder] - Sorting direction (defaults to 'desc')
 * @returns {Promise<Object>} Object containing the list of loans and pagination metadata
 * @throws {Error} Propagates any database or connection errors
 */
export const getAllLoans = async (query) => {
  try {
    const { status, memberId, bookId, startDate, endDate, page: queryPage, limit: queryLimit, sortBy, sortOrder } = query;

    const page = queryPage ?? 1;
    const limit = queryLimit ?? 10;
    const skip = (page - 1) * limit;

    const where = {};

    if (status) {
      where.status = status;
    }

    if (memberId) {
      where.userId = memberId;
    }

    if (bookId) {
      where.bookId = bookId;
    }

    if (startDate || endDate) {
      where.issueDate = {};
      if (startDate) {
        where.issueDate.gte = new Date(startDate);
      }
      if (endDate) {
        where.issueDate.lte = new Date(endDate);
      }
    }

    // Retrieve total record count matching filters
    const total = await prisma.loan.count({
      where
    });

    // Map 'loanDate' parameter to Prisma 'issueDate' field
    let prismaSortField = sortBy ?? 'createdAt';
    if (prismaSortField === 'loanDate') {
      prismaSortField = 'issueDate';
    }

    const loans = await prisma.loan.findMany({
      where,
      select: LOAN_SELECT,
      orderBy: {
        [prismaSortField]: sortOrder ?? 'desc'
      },
      skip,
      take: limit
    });

    const logMeta = {
      action: 'admin_get_all_loans',
      page,
      limit,
      total,
      count: loans.length
    };
    if (status) logMeta.status = status;
    if (memberId) logMeta.memberId = memberId;
    if (bookId) logMeta.bookId = bookId;
    if (startDate) logMeta.startDate = startDate;
    if (endDate) logMeta.endDate = endDate;

    logger.info('[LOAN] Admin loans retrieved successfully', logMeta);

    return {
      loans: normalizeLoansResponse(loans),
      pagination: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit)
      }
    };
  } catch (error) {
    logger.error(
      '[LOAN] Unexpected error during admin loans retrieval',
      {
        action: 'admin_get_all_loans_error',
        reason: error.message
      },
      error.stack
    );
    throw error;
  }
};






