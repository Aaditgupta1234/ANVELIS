/**
 * @fileoverview Loan module database selection mappings.
 *
 * Configures the fields to extract from the database when querying loan transactions.
 *
 * @module shared/selects/loan.select
 */

/**
 * Prisma query select mapping for retrieving Loan database entries.
 * @type {Object}
 */
const LOAN_BOOK_SELECT = {
  id: true,
  title: true,
  isbn: true,
  coverImage: true,
  coverImagePath: true,
  pdfUrl: true,
  pdfPath: true,
  authors: {
    select: {
      author: {
        select: {
          id: true,
          fullName: true
        }
      }
    }
  }
};

export const LOAN_SELECT = {
  id: true,
  userId: true,
  bookId: true,
  copyId: true,
  issueDate: true,
  dueDate: true,
  returnDate: true,
  fineAmount: true,
  status: true,
  renewCount: true,
  createdAt: true,
  updatedAt: true,
  user: {
    select: {
      id: true,
      username: true,
      email: true
    }
  },
  book: {
    select: LOAN_BOOK_SELECT
  },
  bookCopy: {
    select: {
      id: true,
      bookId: true,
      barcode: true,
      shelfLocation: true,
      condition: true,
      status: true,
      purchaseDate: true,
      createdAt: true,
      updatedAt: true,
      book: {
        select: LOAN_BOOK_SELECT
      }
    }
  }
};
