-- AlterTable: Add direct bookId reference to Loan and make copyId nullable
ALTER TABLE "Loan" ADD COLUMN "bookId" TEXT;
ALTER TABLE "Loan" ALTER COLUMN "copyId" DROP NOT NULL;

-- Backfill bookId from BookCopy.bookId for all existing historical Loan records
UPDATE "Loan" AS l
SET "bookId" = bc."bookId"
FROM "BookCopy" AS bc
WHERE l."copyId" = bc."id"
  AND l."bookId" IS NULL;

-- Enforce NOT NULL once historical records are backfilled
ALTER TABLE "Loan" ALTER COLUMN "bookId" SET NOT NULL;

-- CreateIndex
CREATE INDEX "Loan_bookId_idx" ON "Loan"("bookId");

-- CreateIndex
CREATE INDEX "Loan_userId_bookId_idx" ON "Loan"("userId", "bookId");

-- AddForeignKey
ALTER TABLE "Loan" ADD CONSTRAINT "Loan_bookId_fkey" FOREIGN KEY ("bookId") REFERENCES "Book"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
