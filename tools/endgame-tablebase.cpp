// Generates assets/chess-endgames.bin from the complete legal state graph.
// c++ -std=c++17 -O3 tools/endgame-tablebase.cpp -o /tmp/chess-endgames
// /tmp/chess-endgames assets/chess-endgames.bin
#include <algorithm>
#include <array>
#include <cassert>
#include <cstdint>
#include <cstdlib>
#include <fstream>
#include <iostream>
#include <queue>
#include <vector>

namespace {
enum Material { Queen, Rook, Pawn, Materials };
constexpr int Plane = 64 * 64 * 64 * 2;
constexpr int Size = Materials * Plane;
constexpr int Draw = -1;
constexpr int Illegal = -128;

struct Position {
    int material;
    int king;
    int defender;
    int piece;
    int side; // 0 = strong side, 1 = defending king
};

int square(int file, int rank) { return rank * 8 + file; }
int file(int cell) { return cell % 8; }
int rank(int cell) { return cell / 8; }
bool onBoard(int x, int y) { return x >= 0 && x < 8 && y >= 0 && y < 8; }
bool adjacent(int a, int b) { return std::abs(file(a) - file(b)) <= 1 && std::abs(rank(a) - rank(b)) <= 1; }

int index(Position p) {
    return p.material * Plane + ((p.king * 64 + p.defender) * 64 + p.piece) * 2 + p.side;
}
Position decode(int id) {
    return {id / Plane, id / (64 * 64 * 2) % 64, id / (64 * 2) % 64, id / 2 % 64, id % 2};
}

bool attacked(int material, int piece, int stop, int target) {
    const int dx = file(target) - file(piece), dy = rank(target) - rank(piece);
    if (material == Pawn) return dy == 1 && std::abs(dx) == 1;
    if (dx && dy && (material == Rook || std::abs(dx) != std::abs(dy))) return false;
    const int step = (dx > 0) - (dx < 0) + 8 * ((dy > 0) - (dy < 0));
    if (!step) return false;
    for (int at = piece + step; at != target; at += step)
        if (at == stop) return false;
    return true;
}

bool valid(Position p) {
    if (p.piece == p.king || p.piece == p.defender || adjacent(p.king, p.defender)) return false;
    if (p.material == Pawn && (rank(p.piece) == 0 || rank(p.piece) == 7)) return false;
    return p.side || !attacked(p.material, p.piece, p.king, p.defender);
}

constexpr std::array<std::array<int, 2>, 8> Directions = {{
    {0, 1}, {0, -1}, {1, 0}, {-1, 0}, {1, 1}, {-1, 1}, {1, -1}, {-1, -1},
}};

template <typename Use>
void successors(Position p, Use use) {
    if (p.side == 1) {
        for (auto dir : Directions) {
            int x = file(p.defender) + dir[0], y = rank(p.defender) + dir[1];
            if (!onBoard(x, y)) continue;
            const int to = square(x, y);
            if (adjacent(p.king, to)) continue;
            if (to == p.piece) use(Draw, true);
            else if (!attacked(p.material, p.piece, p.king, to))
                use(index({p.material, p.king, to, p.piece, 0}), false);
        }
        return;
    }
    for (auto dir : Directions) {
        int x = file(p.king) + dir[0], y = rank(p.king) + dir[1];
        if (!onBoard(x, y)) continue;
        const int to = square(x, y);
        if (to != p.piece && !adjacent(to, p.defender))
            use(index({p.material, to, p.defender, p.piece, 1}), false);
    }
    if (p.material == Pawn) {
        const int to = p.piece + 8;
        if (to == p.king || to == p.defender) return;
        if (rank(to) == 7) {
            use(index({Queen, p.king, p.defender, to, 1}), true);
            use(index({Rook, p.king, p.defender, to, 1}), true);
            use(Draw, true); // Bishop or knight leaves insufficient mating material.
            use(Draw, true);
        } else {
            use(index({Pawn, p.king, p.defender, to, 1}), true);
            if (rank(p.piece) == 1 && to + 8 != p.king && to + 8 != p.defender)
                use(index({Pawn, p.king, p.defender, to + 8, 1}), true);
        }
        return;
    }
    const int directions = p.material == Queen ? Directions.size() : 4;
    for (int d = 0; d < directions; ++d) {
        const auto dir = Directions[d];
        int x = file(p.piece) + dir[0], y = rank(p.piece) + dir[1];
        while (onBoard(x, y)) {
            int to = square(x, y);
            if (to == p.king || to == p.defender) break;
            use(index({p.material, p.king, p.defender, to, 1}), false);
            x += dir[0];
            y += dir[1];
        }
    }
}

struct Graph {
    std::vector<uint8_t> degree = std::vector<uint8_t>(Size);
    std::vector<uint32_t> offsets = std::vector<uint32_t>(Size + 1);
    std::vector<uint32_t> parents; // High bit marks a pawn move or promotion.
    std::vector<int8_t> mate = std::vector<int8_t>(Size, Illegal);

    Graph() {
        for (int id = 0; id < Size; ++id)
            if (valid(decode(id))) mate[id] = 0;
        for (int id = 0; id < Size; ++id) {
            if (mate[id] == Illegal) continue;
            successors(decode(id), [&](int child, bool) {
                ++degree[id];
                if (child == Draw) return;
                assert(mate[child] != Illegal);
                ++offsets[child + 1];
            });
        }
        for (int id = 1; id <= Size; ++id) offsets[id] += offsets[id - 1];
        parents.resize(offsets.back());
        auto next = offsets;
        for (int id = 0; id < Size; ++id) {
            if (mate[id] == Illegal) continue;
            successors(decode(id), [&](int child, bool resets) {
                if (child != Draw) parents[next[child]++] = id | (uint32_t(resets) << 31);
            });
        }
    }
};

using Queue = std::priority_queue<std::pair<int, int>, std::vector<std::pair<int, int>>, std::greater<>>;

// Resolve a win at its first forced mate and a loss at its latest defensive move.
// Positions left unresolved can keep play in the draw set indefinitely.
void solveMate(Graph& graph) {
    Queue queue;
    auto remaining = graph.degree;
    for (int id = 0; id < Size; ++id) {
        if (graph.mate[id] == Illegal || graph.degree[id]) continue;
        const Position p = decode(id);
        if (p.side && attacked(p.material, p.piece, p.king, p.defender)) {
            graph.mate[id] = -1; // Sign is W/D/L, magnitude is mate distance + 1.
            queue.emplace(0, id);
        }
    }
    while (!queue.empty()) {
        const auto [distance, id] = queue.top();
        queue.pop();
        for (auto it = graph.offsets[id]; it < graph.offsets[id + 1]; ++it) {
            int parent = graph.parents[it] & 0x7fffffffu;
            if (graph.mate[parent]) continue;
            if (graph.mate[id] < 0) graph.mate[parent] = distance + 2;
            else if (--remaining[parent] == 0) graph.mate[parent] = -(distance + 2);
            else continue;
            queue.emplace(distance + 1, parent);
        }
    }
}

// Distance to the next zeroing move or mate on paths that preserve W/D/L.
// A reset wins from that point because every decisive case has mate within 100
// plies from a fresh counter. The defender maximizes the countdown instead.
std::vector<int8_t> solveZero(const Graph& graph) {
    Queue queue;
    std::vector<int8_t> zero(Size, -1);
    std::vector<uint8_t> remaining(Size);
    auto mark = [&](int id, int distance) {
        assert(distance <= 100);
        if (zero[id] >= 0) return;
        zero[id] = distance;
        queue.emplace(distance, id);
    };
    for (int id = 0; id < Size; ++id) {
        const int mate = graph.mate[id];
        if (!mate || mate == Illegal) continue;
        assert(std::abs(mate) - 1 <= 100);
        if (mate == -1) { mark(id, 0); continue; }
        bool canReset = false;
        successors(decode(id), [&](int child, bool resets) {
            if (child == Draw || int(graph.mate[child]) * mate >= 0) return;
            if (resets) canReset = true;
            else ++remaining[id];
        });
        if ((mate > 0 && canReset) || (mate < 0 && !remaining[id])) mark(id, 1);
    }
    while (!queue.empty()) {
        const auto [distance, id] = queue.top();
        queue.pop();
        for (auto it = graph.offsets[id]; it < graph.offsets[id + 1]; ++it) {
            auto edge = graph.parents[it];
            int parent = edge & 0x7fffffffu;
            if ((edge >> 31) || zero[parent] >= 0 || int(graph.mate[id]) * graph.mate[parent] >= 0) continue;
            if (graph.mate[parent] > 0 || --remaining[parent] == 0) mark(parent, distance + 1);
        }
    }
    return zero;
}
}

int main(int argc, char** argv) {
    if (argc != 2) {
        std::cerr << "usage: chess-endgames <output-file>\n";
        return 1;
    }
    Graph graph;
    solveMate(graph);
    const auto zero = solveZero(graph);
    std::ofstream out(argv[1], std::ios::binary);
    for (int material = 0; material < Materials; ++material) {
        size_t wdl = 0;
        int maximum = 0;
        for (int king = 0; king < 64; ++king) for (int defender = 0; defender < 64; ++defender)
            for (int row = 0; row < 8; ++row) for (int col = 0; col < 4; ++col) for (int side = 0; side < 2; ++side) {
                const int id = index({material, king, defender, square(col, row), side});
                const auto mate = graph.mate[id];
                if (mate && mate != Illegal) {
                    assert(zero[id] >= 0);
                    ++wdl;
                    maximum = std::max(maximum, std::abs(int(mate)) - 1);
                }
                out.put(static_cast<char>(mate));
                out.put(static_cast<char>(std::max(0, int(zero[id]))));
            }
        std::cout << "material " << material << ", decisive " << wdl << ", max mate plies " << maximum << '\n';
    }
    return out ? 0 : 1;
}
