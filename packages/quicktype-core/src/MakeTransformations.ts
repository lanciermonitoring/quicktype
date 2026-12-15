import {
    arraySortByInto,
    iterableFind,
    iterableFirst,
    iterableSome,
    mapMapEntries,
    setFilter,
    withDefault,
} from "collection-utils";

import {
    minMaxLengthForType,
    minMaxValueForType,
} from "./attributes/Constraints";
import { StringTypes } from "./attributes/StringTypes";
import {
    type TypeAttributes,
    combineTypeAttributes,
    emptyTypeAttributes,
} from "./attributes/TypeAttributes";
import type { GraphRewriteBuilder } from "./GraphRewriting";
import type { RunContext } from "./Run";
import { assert, defined, panic } from "./support/Support";
import type { TargetLanguage } from "./TargetLanguage";
import {
    ArrayDecodingTransformer,
    ChoiceTransformer,
    DecodingChoiceTransformer,
    DecodingTransformer,
    MinMaxLengthCheckTransformer,
    MinMaxValueTransformer,
    ParseStringTransformer,
    StringMatchTransformer,
    StringProducerTransformer,
    Transformation,
    type Transformer,
    UnionInstantiationTransformer,
    transformationTypeAttributeKind,
} from "./Transformers";
import {
    ArrayType,
    EnumType,
    type PrimitiveStringTypeKind,
    type PrimitiveType,
    type Type,
    type TypeKind,
    UnionType,
    isNumberTypeKind,
    isPrimitiveStringTypeKind,
    targetTypeKindForTransformedStringTypeKind,
} from "./Type";
import type { TypeGraph } from "./Type/TypeGraph";
import { type TypeRef, typeRefIndex } from "./Type/TypeRef";

function transformationAttributes(
    graph: TypeGraph,
    reconstitutedTargetType: TypeRef,
    transformer: Transformer,
    debugPrintTransformations: boolean,
): TypeAttributes {
    const transformation = new Transformation(
        graph,
        reconstitutedTargetType,
        transformer,
    );
    if (debugPrintTransformations) {
        console.log(
            `transformation for ${typeRefIndex(reconstitutedTargetType)}:`,
        );
        transformation.debugPrint();
        console.log("reverse:");
        transformation.reverse.debugPrint();
    }

    return transformationTypeAttributeKind.makeAttributes(transformation);
}

type EnumCaseKind = "string" | "integer" | "double" | "bool";

function enumCasesByKind(enumType: EnumType): Map<EnumCaseKind, string[]> {
    const numberKind = Array.from(enumType.numberCases).every((n) =>
        Number.isInteger(n),
    )
        ? "integer"
        : "double";
    const result = new Map<EnumCaseKind, string[]>();
    for (const c of enumType.cases) {
        const kind =
            typeof c === "string"
                ? "string"
                : typeof c === "boolean"
                  ? "bool"
                  : numberKind;
        let cases = result.get(kind);
        if (cases === undefined) {
            cases = [];
            result.set(kind, cases);
        }

        cases.push(String(c));
    }

    return result;
}

function enumCaseSourceType(
    builder: GraphRewriteBuilder<Type>,
    kind: EnumCaseKind,
): TypeRef {
    if (kind === "string") {
        return builder.getStringType(
            emptyTypeAttributes,
            StringTypes.unrestricted,
        );
    }

    return builder.getPrimitiveType(kind);
}

function makeEnumTransformer(
    graph: TypeGraph,
    cases: readonly string[],
    sourceType: TypeRef,
    continuation?: Transformer,
): Transformer {
    const sortedCases = Array.from(cases).sort();
    const caseTransformers = sortedCases.map(
        (c) =>
            new StringMatchTransformer(
                graph,
                sourceType,
                new StringProducerTransformer(
                    graph,
                    sourceType,
                    continuation,
                    c,
                ),
                c,
            ),
    );
    return new ChoiceTransformer(graph, sourceType, caseTransformers);
}

function replaceUnion(
    union: UnionType,
    builder: GraphRewriteBuilder<Type>,
    forwardingRef: TypeRef,
    transformedTypes: Set<Type>,
    debugPrintTransformations: boolean,
): TypeRef {
    const graph = builder.typeGraph;

    assert(union.members.size > 0, "We can't have empty unions");

    // Type attributes that we lost during reconstitution.
    let additionalAttributes = emptyTypeAttributes;

    function reconstituteMember(t: Type): TypeRef {
        // Special handling for some transformed string type kinds: The type in
        // the union must be the target type, so if one already exists, use that
        // one, otherwise make a new one.
        if (isPrimitiveStringTypeKind(t.kind)) {
            const targetTypeKind = targetTypeKindForTransformedStringTypeKind(
                t.kind,
            );
            if (targetTypeKind !== undefined) {
                const targetTypeMember = union.findMember(targetTypeKind);
                additionalAttributes = combineTypeAttributes(
                    "union",
                    additionalAttributes,
                    t.getAttributes(),
                );
                if (targetTypeMember !== undefined) {
                    return builder.reconstituteType(targetTypeMember);
                }

                return builder.getPrimitiveType(targetTypeKind);
            }
        }

        return builder.reconstituteType(t);
    }

    const reconstitutedMembersByKind = mapMapEntries(
        union.members.entries(),
        (m) => [m.kind, reconstituteMember(m)],
    );
    const reconstitutedMemberSet = new Set(reconstitutedMembersByKind.values());
    const haveUnion = reconstitutedMemberSet.size > 1;

    if (!haveUnion) {
        builder.setLostTypeAttributes();
    }

    const reconstitutedTargetType = haveUnion
        ? builder.getUnionType(union.getAttributes(), reconstitutedMemberSet)
        : defined(iterableFirst(reconstitutedMemberSet));

    function memberForKind(kind: TypeKind): number {
        return defined(reconstitutedMembersByKind.get(kind));
    }

    function consumer(memberTypeRef: TypeRef): Transformer | undefined {
        if (!haveUnion) return undefined;
        return new UnionInstantiationTransformer(graph, memberTypeRef);
    }

    function transformerForKind(
        kind: TypeKind,
    ): DecodingTransformer | undefined {
        const member = union.findMember(kind);
        if (member === undefined) return undefined;
        const memberTypeRef = memberForKind(kind);
        return new DecodingTransformer(
            graph,
            memberTypeRef,
            consumer(memberTypeRef),
        );
    }

    const transformedEnum = iterableFind(
        union.members,
        (t) => t instanceof EnumType && transformedTypes.has(t),
    ) as EnumType | undefined;
    const enumCases =
        transformedEnum === undefined
            ? new Map<EnumCaseKind, string[]>()
            : enumCasesByKind(transformedEnum);

    function transformerForPrimitiveKind(
        kind: "integer" | "double" | "bool",
    ): Transformer | undefined {
        const primitiveTransformer = transformerForKind(kind);
        const cases = enumCases.get(kind);
        if (cases === undefined) return primitiveTransformer;

        const sourceType = enumCaseSourceType(builder, kind);
        const enumTransformer = makeEnumTransformer(
            graph,
            cases,
            sourceType,
            consumer(memberForKind("enum")),
        );
        if (primitiveTransformer === undefined) {
            return new DecodingTransformer(graph, sourceType, enumTransformer);
        }

        return new DecodingTransformer(
            graph,
            sourceType,
            new ChoiceTransformer(graph, sourceType, [
                enumTransformer,
                defined(primitiveTransformer.consumer),
            ]),
        );
    }

    let maybeStringType: TypeRef | undefined = undefined;
    function getStringType(): TypeRef {
        if (maybeStringType === undefined) {
            maybeStringType = builder.getStringType(
                emptyTypeAttributes,
                StringTypes.unrestricted,
            );
        }

        return maybeStringType;
    }

    function transformerForStringType(t: Type): Transformer | undefined {
        const memberRef = memberForKind(t.kind);
        if (t.kind === "string") {
            const minMax = minMaxLengthForType(t);
            if (minMax === undefined) {
                return consumer(memberRef);
            }

            const [min, max] = minMax;
            return new MinMaxLengthCheckTransformer(
                graph,
                getStringType(),
                consumer(memberRef),
                min,
                max,
            );
        }
        if (t instanceof EnumType && transformedTypes.has(t)) {
            return makeEnumTransformer(
                graph,
                defined(enumCases.get("string")),
                getStringType(),
                consumer(memberRef),
            );
        }

        return new ParseStringTransformer(
            graph,
            getStringType(),
            consumer(memberRef),
        );
    }

    const stringTypes = arraySortByInto(
        Array.from(union.stringTypeMembers).filter(
            (t) => t !== transformedEnum || enumCases.has("string"),
        ),
        (t) => t.kind,
    );
    let transformerForString: Transformer | undefined;
    if (stringTypes.length === 0) {
        transformerForString = undefined;
    } else if (stringTypes.length === 1) {
        const t = stringTypes[0];
        transformerForString = new DecodingTransformer(
            graph,
            getStringType(),
            transformerForStringType(t),
        );
    } else {
        transformerForString = new DecodingTransformer(
            graph,
            getStringType(),
            new ChoiceTransformer(
                graph,
                getStringType(),
                stringTypes.map((t) => defined(transformerForStringType(t))),
            ),
        );
    }

    const transformerForClass = transformerForKind("class");
    const transformerForMap = transformerForKind("map");
    assert(
        transformerForClass === undefined || transformerForMap === undefined,
        "Can't have both class and map in a transformed union",
    );
    const transformerForObject = transformerForClass ?? transformerForMap;

    const transformer = new DecodingChoiceTransformer(
        graph,
        builder.getPrimitiveType("any"),
        transformerForKind("null"),
        transformerForPrimitiveKind("integer"),
        transformerForPrimitiveKind("double"),
        transformerForPrimitiveKind("bool"),
        transformerForString,
        transformerForKind("array"),
        transformerForObject,
    );
    const attributes = transformationAttributes(
        graph,
        reconstitutedTargetType,
        transformer,
        debugPrintTransformations,
    );
    return builder.getPrimitiveType(
        "any",
        combineTypeAttributes("union", attributes, additionalAttributes),
        forwardingRef,
    );
}

function replaceArray(
    arrayType: ArrayType,
    builder: GraphRewriteBuilder<Type>,
    forwardingRef: TypeRef,
    debugPrintTransformations: boolean,
): TypeRef {
    const anyType = builder.getPrimitiveType("any");
    const anyArrayType = builder.getArrayType(emptyTypeAttributes, anyType);
    const reconstitutedItems = builder.reconstituteType(arrayType.items);
    const transformer = new ArrayDecodingTransformer(
        builder.typeGraph,
        anyArrayType,
        undefined,
        reconstitutedItems,
        new DecodingTransformer(builder.typeGraph, anyType, undefined),
    );

    const reconstitutedArray = builder.getArrayType(
        builder.reconstituteTypeAttributes(arrayType.getAttributes()),
        reconstitutedItems,
    );

    const attributes = transformationAttributes(
        builder.typeGraph,
        reconstitutedArray,
        transformer,
        debugPrintTransformations,
    );

    return builder.getArrayType(attributes, anyType, forwardingRef);
}

function replaceEnum(
    enumType: EnumType,
    builder: GraphRewriteBuilder<Type>,
    forwardingRef: TypeRef,
    debugPrintTransformations: boolean,
): TypeRef {
    const graph = builder.typeGraph;
    const casesByKind = enumCasesByKind(enumType);
    function decoderForKind(kind: EnumCaseKind): Transformer | undefined {
        const cases = casesByKind.get(kind);
        if (cases === undefined) return undefined;
        const sourceType = enumCaseSourceType(builder, kind);
        return new DecodingTransformer(
            graph,
            sourceType,
            makeEnumTransformer(graph, cases, sourceType),
        );
    }

    const kinds = Array.from(casesByKind.keys());
    const singleKind = kinds.length === 1 ? kinds[0] : undefined;
    const transformer =
        singleKind !== undefined
            ? defined(decoderForKind(singleKind))
            : new DecodingChoiceTransformer(
                  graph,
                  builder.getPrimitiveType("any"),
                  undefined,
                  decoderForKind("integer"),
                  decoderForKind("double"),
                  decoderForKind("bool"),
                  decoderForKind("string"),
                  undefined,
                  undefined,
              );
    const reconstitutedEnum = builder.getEnumType(
        enumType.getAttributes(),
        enumType.cases,
    );
    const attributes = transformationAttributes(
        graph,
        reconstitutedEnum,
        transformer,
        debugPrintTransformations,
    );
    // A number or any stand-in would be merged away when unions are flattened later.
    return builder.getStringType(
        attributes,
        StringTypes.unrestricted,
        forwardingRef,
    );
}

function replaceNumber(
    t: PrimitiveType,
    builder: GraphRewriteBuilder<Type>,
    forwardingRef: TypeRef,
    debugPrintTransformations: boolean,
): TypeRef {
    const stringType = builder.getStringType(
        emptyTypeAttributes,
        StringTypes.unrestricted,
    );
    const [min, max] = defined(minMaxValueForType(t));
    const transformer = new DecodingTransformer(
        builder.typeGraph,
        stringType,
        new MinMaxValueTransformer(
            builder.typeGraph,
            stringType,
            undefined,
            min,
            max,
        ),
    );
    const reconstitutedAttributes = builder.reconstituteTypeAttributes(
        t.getAttributes(),
    );
    const attributes = transformationAttributes(
        builder.typeGraph,
        builder.getPrimitiveType("double", reconstitutedAttributes, undefined),
        transformer,
        debugPrintTransformations,
    );
    return builder.getPrimitiveType("double", attributes, forwardingRef);
}

function replaceString(
    t: PrimitiveType,
    builder: GraphRewriteBuilder<Type>,
    forwardingRef: TypeRef,
    debugPrintTransformations: boolean,
): TypeRef {
    const [min, max] = defined(minMaxLengthForType(t));
    const reconstitutedAttributes = builder.reconstituteTypeAttributes(
        t.getAttributes(),
    );
    const stringType = builder.getStringType(
        emptyTypeAttributes,
        StringTypes.unrestricted,
    );
    const transformer = new DecodingTransformer(
        builder.typeGraph,
        stringType,
        new MinMaxLengthCheckTransformer(
            builder.typeGraph,
            stringType,
            undefined,
            min,
            max,
        ),
    );
    const attributes = transformationAttributes(
        builder.typeGraph,
        builder.getStringType(reconstitutedAttributes, undefined),
        transformer,
        debugPrintTransformations,
    );
    return builder.getStringType(
        attributes,
        StringTypes.unrestricted,
        forwardingRef,
    );
}

function replaceTransformedStringType(
    t: PrimitiveType,
    kind: PrimitiveStringTypeKind,
    builder: GraphRewriteBuilder<Type>,
    forwardingRef: TypeRef,
    debugPrintTransformations: boolean,
): TypeRef {
    const reconstitutedAttributes = builder.reconstituteTypeAttributes(
        t.getAttributes(),
    );
    const targetTypeKind = withDefault(
        targetTypeKindForTransformedStringTypeKind(kind),
        kind,
    );
    const stringType = builder.getStringType(
        emptyTypeAttributes,
        StringTypes.unrestricted,
    );
    const transformer = new DecodingTransformer(
        builder.typeGraph,
        stringType,
        new ParseStringTransformer(builder.typeGraph, stringType, undefined),
    );
    const attributes = transformationAttributes(
        builder.typeGraph,
        builder.getPrimitiveType(targetTypeKind, reconstitutedAttributes),
        transformer,
        debugPrintTransformations,
    );
    return builder.getStringType(
        attributes,
        StringTypes.unrestricted,
        forwardingRef,
    );
}

export function makeTransformations(
    ctx: RunContext,
    graph: TypeGraph,
    targetLanguage: TargetLanguage,
): TypeGraph {
    const transformedTypes = setFilter(graph.allTypesUnordered(), (t) => {
        if (targetLanguage.needsTransformerForType(t)) return true;
        if (!(t instanceof UnionType)) return false;
        const stringMembers = t.stringTypeMembers;
        if (stringMembers.size <= 1) return false;
        return iterableSome(stringMembers, (m) =>
            targetLanguage.needsTransformerForType(m),
        );
    });

    function replace(
        setOfOneUnion: ReadonlySet<Type>,
        builder: GraphRewriteBuilder<Type>,
        forwardingRef: TypeRef,
    ): TypeRef {
        const t = defined(iterableFirst(setOfOneUnion));
        if (t instanceof UnionType) {
            return replaceUnion(
                t,
                builder,
                forwardingRef,
                transformedTypes,
                ctx.debugPrintTransformations,
            );
        }

        if (t instanceof ArrayType) {
            return replaceArray(
                t,
                builder,
                forwardingRef,
                ctx.debugPrintTransformations,
            );
        }

        if (t instanceof EnumType) {
            return replaceEnum(
                t,
                builder,
                forwardingRef,
                ctx.debugPrintTransformations,
            );
        }

        if (t.kind === "string") {
            return replaceString(
                t as PrimitiveType,
                builder,
                forwardingRef,
                ctx.debugPrintTransformations,
            );
        }

        if (isNumberTypeKind(t.kind)) {
            return replaceNumber(
                t as PrimitiveType,
                builder,
                forwardingRef,
                ctx.debugPrintTransformations,
            );
        }

        if (isPrimitiveStringTypeKind(t.kind)) {
            return replaceTransformedStringType(
                t as PrimitiveType,
                t.kind,
                builder,
                forwardingRef,
                ctx.debugPrintTransformations,
            );
        }

        return panic(`Cannot make transformation for type ${t.kind}`);
    }

    const groups = Array.from(transformedTypes).map((t) => [t]);
    return graph.rewrite(
        "make-transformations",
        ctx.stringTypeMapping,
        false,
        groups,
        ctx.debugPrintReconstitution,
        replace,
    );
}
