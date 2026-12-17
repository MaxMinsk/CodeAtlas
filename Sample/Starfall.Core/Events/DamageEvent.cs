using Starfall.Core.Characters;

namespace Starfall.Core.Events;

public sealed record DamageEvent(Character Target, int Amount);
