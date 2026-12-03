import { Module } from "@nestjs/common"

import { LeadsModule } from "../leads/leads.module"
import { MailModule } from "../mail/mail.module"
import { RecordsModule } from "../records/records.module"
import { FormsController, PublicFormsController } from "./forms.controller"
import { FormsService } from "./forms.service"

@Module({
  imports: [LeadsModule, RecordsModule, MailModule],
  controllers: [FormsController, PublicFormsController],
  providers: [FormsService],
})
export class FormsModule {}
