import { requirePagePermission } from "@/lib/staff";
import type { Metadata } from "next";
import { prisma } from "@/lib/prisma";
import { AdminPageHeader } from "../_components/admin-page-header";
import { ProductsTable } from "./_components/products-table";

export const metadata: Metadata = {
  title: "ניהול מוצרים",
  robots: { index: false, follow: false },
};

export default async function AdminProductsPage() {
  await requirePagePermission("products.read", "/admin/products");
  const [products, categories] = await Promise.all([
    prisma.product.findMany({
      include: { category: true },
      orderBy: { createdAt: "desc" },
      // Safety cap so a store with 100k products doesn't OOM the admin.
      // The list is searchable/filterable client-side within this window;
      // larger catalogs should move to server-side pagination.
      take: 1000,
    }),
    // Lean list for the "move to category" bulk action modal
    prisma.category.findMany({
      select: { id: true, name: true },
      orderBy: { sortOrder: "asc" },
    }),
  ]);

  return (
    <div className="p-8">
      <AdminPageHeader
        title="מוצרים"
        subtitle={`${products.length} מוצרים במסד`}
        action={{ label: "+ מוצר חדש", href: "/admin/products/new" }}
      />
      <ProductsTable products={products} categories={categories} />
    </div>
  );
}
