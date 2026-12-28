-- CreateIndex
CREATE INDEX "product_categoryId_isActive_idx" ON "product"("categoryId", "isActive");
