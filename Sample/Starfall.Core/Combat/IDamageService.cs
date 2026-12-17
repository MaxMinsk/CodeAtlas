using Starfall.Core.Characters;

namespace Starfall.Core.Combat;

public interface IDamageService
{
    int ApplyDamage(Character target, int amount);
    int ApplyDamage(Character target, Weapon weapon);
}
