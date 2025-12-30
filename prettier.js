import prettier from "prettier";

const raw = {
    "id": "b2449e21-ee7b-4e20-8b44-0c60169921c6",
    "type": "subscribe",
    "payload": {
        "query": "subscription TurboTokenExpiration {\n  turboTokenExpiration {\n    rank\n    tokenId\n  }\n}",
        "operationName": "TurboTokenExpiration",
        "variables": {}
    }
}


const prettyQuery = await prettier.format(raw.payload.query, {
    parser: "graphql"
});

console.log(prettyQuery);
