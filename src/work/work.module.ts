import { Module } from "@nestjs/common"

import { KnowledgeModule } from "../knowledge/knowledge.module"
import { OutreachModule } from "../outreach/outreach.module"
import { NotificationsService } from "./notifications.service"
import { WorkController } from "./work.controller"
import { WorkService } from "./work.service"

@Module({
  imports: [OutreachModule, KnowledgeModule],
  controllers: [WorkController],
  providers: [WorkService, NotificationsService],
  exports: [NotificationsService],
})
export class WorkModule {}
