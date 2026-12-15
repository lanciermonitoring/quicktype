import {
    anyTypeIssueAnnotation,
    nullTypeIssueAnnotation,
} from "../../Annotation";
import {
    ConvenienceRenderer,
    type ForbiddenWordsInfo,
} from "../../ConvenienceRenderer";
import type { Name, Namer } from "../../Naming";
import type { RenderContext } from "../../Renderer";
import { type Sourcelike, maybeAnnotated } from "../../Source";
import type { TargetLanguage } from "../../TargetLanguage";
import type {
    ClassType,
    EnumType,
    Type,
    UnionType,
} from "../../Type";
import {
    matchType,
    nullableFromUnion,
    removeNullFromUnion,
} from "../../Type/TypeUtils";

import { keywords } from "./constants";
import {
    camelNamingFunction,
    crystalStringEscape,
    snakeNamingFunction,
} from "./utils";

export class CrystalRenderer extends ConvenienceRenderer {
    public constructor(
        targetLanguage: TargetLanguage,
        renderContext: RenderContext,
    ) {
        super(targetLanguage, renderContext);
    }

    protected makeNamedTypeNamer(): Namer {
        return camelNamingFunction;
    }

    protected namerForObjectProperty(): Namer | null {
        return snakeNamingFunction;
    }

    protected makeUnionMemberNamer(): Namer | null {
        return camelNamingFunction;
    }

    protected makeEnumCaseNamer(): Namer | null {
        return camelNamingFunction;
    }

    protected forbiddenNamesForGlobalNamespace(): readonly string[] {
        return keywords;
    }

    protected forbiddenForObjectProperties(
        _c: ClassType,
        _className: Name,
    ): ForbiddenWordsInfo {
        return { names: [], includeGlobalForbidden: true };
    }

    protected forbiddenForUnionMembers(
        _u: UnionType,
        _unionName: Name,
    ): ForbiddenWordsInfo {
        return { names: [], includeGlobalForbidden: true };
    }

    protected forbiddenForEnumCases(
        _e: EnumType,
        _enumName: Name,
    ): ForbiddenWordsInfo {
        return { names: [], includeGlobalForbidden: true };
    }

    protected get commentLineStart(): string {
        return "# ";
    }

    private nullableCrystalType(t: Type, withIssues: boolean): Sourcelike {
        return [this.crystalType(t, withIssues), "?"];
    }

    protected isImplicitCycleBreaker(t: Type): boolean {
        const kind = t.kind;
        return kind === "array" || kind === "map";
    }

    private crystalType(t: Type, withIssues = false): Sourcelike {
        return matchType<Sourcelike>(
            t,
            (_anyType) =>
                maybeAnnotated(
                    withIssues,
                    anyTypeIssueAnnotation,
                    "JSON::Any?",
                ),
            (_nullType) =>
                maybeAnnotated(withIssues, nullTypeIssueAnnotation, "Nil"),
            (_boolType) => "Bool",
            (_integerType) => "Int32",
            (_doubleType) => "Float64",
            (_stringType) => "String",
            (arrayType) => [
                "Array(",
                this.crystalType(arrayType.items, withIssues),
                ")",
            ],
            (classType) => this.nameForNamedType(classType),
            (mapType) => [
                "Hash(String, ",
                this.crystalType(mapType.values, withIssues),
                ")",
            ],
            (enumType) => this.nameForNamedType(enumType),
            (unionType) => {
                const nullable = nullableFromUnion(unionType);

                if (nullable !== null)
                    return this.nullableCrystalType(nullable, withIssues);

                const [hasNull] = removeNullFromUnion(unionType);

                const name = this.nameForNamedType(unionType);

                return hasNull !== null ? ([name, "?"] as Sourcelike) : name;
            },
        );
    }

    private breakCycle(t: Type, withIssues: boolean): Sourcelike {
        return this.crystalType(t, withIssues);
    }

    private emitRenameAttribute(propName: Name, jsonName: string): void {
        const escapedName = crystalStringEscape(jsonName);
        const namesDiffer = this.sourcelikeToString(propName) !== escapedName;
        if (namesDiffer) {
            this.emitLine('@[JSON::Field(key: "', escapedName, '")]');
        }
    }

    protected emitStructDefinition(c: ClassType, className: Name): void {
        this.emitDescription(this.descriptionForType(c));

        const structBody = (): void =>
            this.forEachClassProperty(c, "none", (name, jsonName, prop) => {
                this.ensureBlankLine();
                this.emitDescription(
                    this.descriptionForClassProperty(c, jsonName),
                );
                this.emitRenameAttribute(name, jsonName);
                this.emitLine(
                    "property ",
                    name,
                    " : ",
                    this.crystalType(prop.type, true),
                );
            });

        this.emitBlock(["class ", className], structBody);
    }

    protected emitBlock(line: Sourcelike, f: () => void): void {
        this.emitLine(line);
        this.indent(() => {
            this.emitLine("include JSON::Serializable");
        });
        this.ensureBlankLine();
        this.indent(f);
        this.emitLine("end");
    }

    protected emitEnum(line: Sourcelike, f: () => void): void {
        this.emitLine(line);
        this.indent(f);
        this.emitLine("end");
    }

    private crystalLiteral(value: string | number | boolean): string {
        return typeof value === "string"
            ? `"${crystalStringEscape(value)}"`
            : String(value);
    }

    protected emitEnumDefinition(e: EnumType, enumName: Name): void {
        this.emitDescription(this.descriptionForType(e));

        const cases: Array<[Name, string | number | boolean]> = [];
        this.forEachEnumCase(e, "none", (name, value) => {
            cases.push([name, value]);
        });
        const numbers = cases
            .map(([, value]) => value)
            .filter((value): value is number => typeof value === "number");
        const integersOnly = numbers.every((n) => Number.isInteger(n));
        const hasInt32Values =
            numbers.length === cases.length &&
            numbers.every(
                (n) => Number.isInteger(n) && n >= -(2 ** 31) && n < 2 ** 31,
            );

        const emitReadCases = (
            kinds: string,
            read: string,
            isCase: (value: string | number | boolean) => boolean,
        ): void => {
            const matching = cases.filter(([, value]) => isCase(value));
            if (matching.length === 0) return;
            this.emitLine("when ", kinds);
            this.indent(() => {
                this.emitLine("case pull.", read);
                for (const [name, value] of matching) {
                    this.emitLine(
                        "when ",
                        this.crystalLiteral(value),
                        " then return ",
                        name,
                    );
                }

                this.emitLine("end");
            });
        };

        this.emitEnum(["enum ", enumName], () => {
            for (const [name, value] of cases) {
                this.emitLine(
                    name,
                    hasInt32Values ? [" = ", String(value)] : [],
                );
            }

            this.ensureBlankLine();
            this.emitLine("def self.new(pull : JSON::PullParser)");
            this.indent(() => {
                this.emitLine("location = pull.location");
                this.emitLine("case pull.kind");
                emitReadCases(
                    ".string?",
                    "read_string",
                    (v) => typeof v === "string",
                );
                if (integersOnly) {
                    emitReadCases(
                        ".int?",
                        "read_int",
                        (v) => typeof v === "number",
                    );
                } else {
                    emitReadCases(
                        ".int?, .float?",
                        "read_float",
                        (v) => typeof v === "number",
                    );
                }

                emitReadCases(
                    ".bool?",
                    "read_bool",
                    (v) => typeof v === "boolean",
                );
                this.emitLine("end");
                this.emitLine(
                    'raise JSON::ParseException.new("Unknown ',
                    enumName,
                    ' value", *location)',
                );
            });
            this.emitLine("end");

            this.ensureBlankLine();
            this.emitLine("def to_json(json : JSON::Builder) : Nil");
            this.indent(() => {
                this.emitLine("case self");
                for (const [name, value] of cases) {
                    const write =
                        typeof value === "string"
                            ? "string"
                            : typeof value === "boolean"
                              ? "bool"
                              : "number";
                    this.emitLine(
                        "in ",
                        name,
                        " then json.",
                        write,
                        "(",
                        this.crystalLiteral(value),
                        ")",
                    );
                }

                this.emitLine("end");
            });
            this.emitLine("end");
        });
    }

    protected emitUnion(u: UnionType, unionName: Name): void {
        const isMaybeWithSingleType = nullableFromUnion(u);

        if (isMaybeWithSingleType !== null) {
            return;
        }

        this.emitDescription(this.descriptionForType(u));

        const [, nonNulls] = removeNullFromUnion(u);

        const types: Sourcelike[][] = [];
        this.forEachUnionMember(u, nonNulls, "none", null, (_name, t) => {
            const crystalType = this.breakCycle(t, true);
            types.push([crystalType]);
        });

        this.emitLine([
            "alias ",
            unionName,
            " = ",
            types
                .map((r) => r.map((sl) => this.sourcelikeToString(sl)))
                .join(" | "),
        ]);
    }

    protected emitTopLevelAlias(t: Type, name: Name): void {
        this.emitLine("alias ", name, " = ", this.crystalType(t));
    }

    protected emitLeadingComments(): void {
        if (this.leadingComments !== undefined) {
            this.emitComments(this.leadingComments);
            return;
        }
    }

    protected emitSourceStructure(): void {
        this.emitLeadingComments();
        this.ensureBlankLine();
        this.emitLine('require "json"');

        this.forEachTopLevel(
            "leading",
            (t, name) => this.emitTopLevelAlias(t, name),
            (t) => this.namedTypeToNameForTopLevel(t) === undefined,
        );

        this.forEachObject(
            "leading-and-interposing",
            (c: ClassType, name: Name) => this.emitStructDefinition(c, name),
        );
        this.forEachUnion("leading-and-interposing", (u, name) =>
            this.emitUnion(u, name),
        );
        this.forEachEnum("leading-and-interposing", (e, name) =>
            this.emitEnumDefinition(e, name),
        );
    }
}
