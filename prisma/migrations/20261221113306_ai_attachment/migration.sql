-- CreateTable
CREATE TABLE "ai_attachment" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "data" BYTEA NOT NULL,
    "fileId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_attachment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ai_attachment_userId_createdAt_idx" ON "ai_attachment"("userId", "createdAt");
