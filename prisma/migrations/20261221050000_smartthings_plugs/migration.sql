-- AlterTable
ALTER TABLE "SmartPlug" ADD COLUMN     "estimatedAt" TIMESTAMP(3),
ADD COLUMN     "estimatedW" DOUBLE PRECISION,
ADD COLUMN     "smartthingsDeviceId" TEXT NOT NULL DEFAULT '';

-- CreateTable
CREATE TABLE "IntegrationCredential" (
    "id" TEXT NOT NULL,
    "data" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IntegrationCredential_pkey" PRIMARY KEY ("id")
);

