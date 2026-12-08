import { Module } from "@nestjs/common"

import { RecordsModule } from "../records/records.module"
import { ClayClient } from "./clay-client"
import { EnrichmentController } from "./enrichment.controller"
import { EnrichmentService } from "./enrichment.service"

@Module({
  imports: [RecordsModule],
  controllers: [EnrichmentController],
  providers: [EnrichmentService, ClayClient],
})
export class EnrichmentModule {}
