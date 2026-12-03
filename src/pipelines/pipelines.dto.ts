import { Transform } from "class-transformer"
import { ArrayMaxSize, IsArray, IsBoolean, IsOptional, IsString, MaxLength } from "class-validator"

const trim = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value)

export class CreatePipelineDto {
  @Transform(trim) @IsString() @MaxLength(80) name!: string
  @Transform(trim) @IsOptional() @IsString() @MaxLength(500) description?: string | null
}

export class RenamePipelineDto {
  @Transform(trim) @IsOptional() @IsString() @MaxLength(80) name?: string
  @Transform(trim) @IsOptional() @IsString() @MaxLength(500) description?: string | null
}

/** The builder's whole list of stages, in order. Each stage is checked by the service (building blocks, actions). */
export class SetStagesDto {
  @IsArray() @ArrayMaxSize(30) stages!: { id?: string; type?: string; name?: string; description?: string | null; actions?: unknown }[]
}

export class SetActiveDto {
  @IsBoolean() active!: boolean
}
